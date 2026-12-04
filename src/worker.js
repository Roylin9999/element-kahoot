// 803 元素搶答（Kahoot 式）後端：Cloudflare Worker，資料存在 D1（綁定名稱 DB）
// ================= 可修改設定 =================
const RULES = {
  LAND_PTS: 300,   // 每佔領一格元素，隊伍加幾分
  LINK_PTS: 100,   // 新佔領的格子和自己隊的格子相鄰（連線），再加幾分
  FULL_PTS: 300,   // 全隊（至少 2 人）都答對，隊伍加幾分
  ITEM_EVERY: 3,   // 連對幾題得到一張道具卡
  ITEM_MAX: 2,     // 每人最多同時拿幾張
  ICE_MS: 3000,    // 冰凍卡讓對手隊伍幾毫秒不能作答
  TEAM_GAP: 1,     // 各隊人數最多只能差幾人（1 = 要輪流補人少的隊）
  HARD_MULT: 1.5,  // 🔥 難題的得分倍數
};
// 元素在週期表上的位置 [週期(列), 族(欄)]，用來畫地圖和判斷相鄰
const POS = {
  H: [1, 1], He: [1, 18],
  Li: [2, 1], B: [2, 13], C: [2, 14], N: [2, 15], O: [2, 16], F: [2, 17], Ne: [2, 18],
  Na: [3, 1], Mg: [3, 2], Al: [3, 13], Si: [3, 14], P: [3, 15], S: [3, 16], Cl: [3, 17], Ar: [3, 18],
  K: [4, 1], Ca: [4, 2], Ti: [4, 4], Cr: [4, 6], Mn: [4, 7], Fe: [4, 8], Co: [4, 9], Ni: [4, 10], Cu: [4, 11], Zn: [4, 12], Br: [4, 17],
  Ag: [5, 11], Sn: [5, 14], I: [5, 17],
  Ba: [6, 2], W: [6, 6], Pt: [6, 10], Au: [6, 11], Hg: [6, 12], Pb: [6, 14],
};
// =============================================
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const rid = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
const jp = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };
// 道具卡：cut 刪去、dbl 雙倍、ice 冰凍、shield 惰性氣體、boom 鈉遇水、save 救援、mirror 反射
const ITEMS = ['cut', 'dbl', 'ice', 'shield', 'boom', 'save', 'mirror'];
let ready = false;
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS rooms(code TEXT PRIMARY KEY, key TEXT, cfg TEXT, phase TEXT, qi INTEGER, total INTEGER, q TEXT, answer INTEGER, qstart INTEGER, dur INTEGER, created INTEGER)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS players(code TEXT, seat INTEGER, token TEXT, team INTEGER, score INTEGER DEFAULT 0, streak INTEGER DEFAULT 0, aq INTEGER DEFAULT -1, choice INTEGER, pts INTEGER DEFAULT 0, ok INTEGER DEFAULT 0, PRIMARY KEY(code, seat))`),
  ]);
  const add = [
    'players ADD COLUMN name TEXT', 'players ADD COLUMN items TEXT', 'players ADD COLUMN dbl INTEGER DEFAULT -1', 'players ADD COLUMN cut INTEGER DEFAULT -1',
    'players ADD COLUMN gq INTEGER DEFAULT -1', 'players ADD COLUMN gi TEXT',
    'rooms ADD COLUMN el TEXT', 'rooms ADD COLUMN land TEXT', 'rooms ADD COLUMN tb TEXT', 'rooms ADD COLUMN frz TEXT', 'rooms ADD COLUMN ev TEXT', 'rooms ADD COLUMN cap TEXT', 'rooms ADD COLUMN rq INTEGER DEFAULT -1', 'rooms ADD COLUMN shield TEXT', 'rooms ADD COLUMN mir TEXT',
  ];
  for (const a of add) { try { await db.prepare('ALTER TABLE ' + a).run(); } catch (e) { /* 已經有這欄 */ } }
  ready = true;
}
// 設定碼：每個座號兩位數 = 倍率×10（10=×1、15=×1.5、24=×2.4），00 = 名單外
const pairs = s => (String(s || '').replace(/\D/g, '').match(/\d\d/g) || []).map(x => Math.min(50, +x));
// 刪去卡：固定刪掉兩個錯的選項（同一人同一題結果固定）
const cutOf = (answer, seat, qi) => { const w = [0, 1, 2, 3].filter(i => i !== answer); w.splice((seat + qi) % 3, 1); return w; };
const TEAM_NAMES = ['金字旁隊', '气字頭隊', '石字旁隊', '有水隊'];
// 各隊人數（可排除某個座號）；加入 t 隊後最多只能比最少的隊多 TEAM_GAP 人
async function teamCounts(db, code, exceptSeat = -1) {
  const r = (await db.prepare('SELECT team, COUNT(*) AS c FROM players WHERE code=? AND seat<>? GROUP BY team').bind(code, exceptSeat).all()).results;
  const c = [0, 0, 0, 0]; r.forEach(x => { if (x.team >= 0 && x.team < 4) c[x.team] = x.c; }); return c;
}
const canPick = (cnt, t) => cnt[t] + 1 - Math.min(...cnt) <= RULES.TEAM_GAP;
const adj = (a, b) => { const p = POS[a], q = POS[b]; return p && q && Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) === 1; };

// 隊伍分數 = 隊員平均分 + 地盤 + 加成
function teamTotals(room, players) {
  const land = jp(room.land, {}), tb = jp(room.tb, [0, 0, 0, 0]);
  return [0, 1, 2, 3].map(k => {
    const ms = players.filter(p => p.team === k), n = ms.length;
    const avg = n ? Math.round(ms.reduce((s, p) => s + p.score, 0) / n) : 0;
    const cells = Object.values(land).filter(t => t === k).length;
    return { n, avg, cells, landPts: cells * RULES.LAND_PTS, bonus: tb[k] || 0, total: avg + cells * RULES.LAND_PTS + (tb[k] || 0) };
  });
}

async function api(req, env, url) {
  const db = env.DB;
  if (!db) return J({ error: '後端還沒綁定 D1 資料庫（變數名稱要叫 DB）' }, 500);
  await init(db);
  const path = url.pathname.replace(/^\/api\//, '');
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  const now = Date.now();
  const getRoom = code => db.prepare('SELECT * FROM rooms WHERE code=?').bind(String(code || '')).first();
  const allPlayers = code => db.prepare('SELECT * FROM players WHERE code=? ORDER BY seat').bind(code).all().then(r => r.results);
  const frzLeft = room => jp(room.frz, [0, 0, 0, 0]).map(t => Math.max(0, t - now));

  if (path === 'create' && req.method === 'POST') {
    const old = now - 2 * 86400000;
    await db.batch([
      db.prepare('DELETE FROM players WHERE code IN (SELECT code FROM rooms WHERE created<?)').bind(old),
      db.prepare('DELETE FROM rooms WHERE created<?').bind(old),
    ]);
    const cfg = { levels: pairs(body.mults), size: Math.max(4, Math.min(40, +body.size || 24)) };
    let code;
    for (let i = 0; i < 20; i++) { code = String(1000 + Math.floor(Math.random() * 9000)); if (!(await getRoom(code))) break; }
    const key = rid(12);
    await db.prepare('INSERT INTO rooms(code,key,cfg,phase,qi,total,created,land,tb,frz,ev,rq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(code, key, JSON.stringify(cfg), 'lobby', -1, Math.max(1, Math.min(50, +body.total || 15)), now, '{}', '[0,0,0,0]', '[0,0,0,0]', '[]', -1).run();
    return J({ code, key, rules: RULES, pos: POS });
  }

  if (path === 'join' && req.method === 'POST') {
    const room = await getRoom(body.code); if (!room) return J({ error: '找不到這個房號，請再確認一次' }, 404);
    const cfg = JSON.parse(room.cfg), seat = Math.floor(+body.seat);
    const name = [...String(body.name || '').replace(/[\u0000-\u001f<>]/g, '').trim()].slice(0, 8).join('');
    if (!name) return J({ error: '請輸入你的名字' }, 400);
    const pick = Math.floor(+body.team);  // 學生自己選隊（0～3）
    if (!(pick >= 0 && pick <= 3)) return J({ error: '請選一個隊伍' }, 400);
    const max = cfg.levels.length || cfg.size;
    if (!(seat >= 1 && seat <= max)) return J({ error: `座號要在 1 到 ${max} 之間` }, 400);
    if (cfg.levels.length && !cfg.levels[seat - 1]) return J({ error: '這個座號不在名單裡，請確認座號' }, 400);
    const p = await db.prepare('SELECT * FROM players WHERE code=? AND seat=?').bind(room.code, seat).first();
    const cnt = await teamCounts(db, room.code, seat);  // 不算自己
    const full = t => !canPick(cnt, t);
    const fullMsg = `各隊人數要平均，現在請選：${[0, 1, 2, 3].filter(t => canPick(cnt, t)).map(t => TEAM_NAMES[t]).join('、')}`;
    if (p) {
      if (p.token === body.token) {
        const team = room.phase === 'lobby' ? pick : p.team;  // 比賽開始後就不能換隊
        if (team !== p.team && full(team)) return J({ error: fullMsg }, 409);
        await db.prepare('UPDATE players SET name=?, team=? WHERE code=? AND seat=?').bind(name, team, room.code, seat).run();
        return J({ token: p.token, team, seat, name });
      }
      return J({ error: '這個座號已經有人加入了。如果是你本人換了平板，請老師在主持台把這個座號移除後再加入。' }, 409);
    }
    if (full(pick)) return J({ error: fullMsg }, 409);
    const team = pick, token = rid(10);
    await db.prepare('INSERT INTO players(code,seat,token,team,name,items) VALUES(?,?,?,?,?,?)').bind(room.code, seat, token, team, name, '[]').run();
    return J({ token, team, seat, name });
  }

  // 加入頁面用：各隊人數和現在可以選的隊
  if (path === 'teams' && req.method === 'GET') {
    const room = await getRoom(url.searchParams.get('code')); if (!room) return J({ error: '找不到這個房號' }, 404);
    const seat = +url.searchParams.get('seat') || -1, cnt = await teamCounts(db, room.code, seat);
    return J({ counts: cnt, ok: [0, 1, 2, 3].map(t => canPick(cnt, t)), lobby: room.phase === 'lobby' });
  }

  if (path === 'state' && req.method === 'GET') {
    const room = await getRoom(url.searchParams.get('code')); if (!room) return J({ error: 'gone' }, 404);
    const seat = +url.searchParams.get('seat');
    const p = await db.prepare('SELECT * FROM players WHERE code=? AND seat=?').bind(room.code, seat).first();
    if (!p || p.token !== url.searchParams.get('token')) return J({ error: 'kicked' }, 403);
    const answered = p.aq === room.qi && room.qi >= 0;
    const out = { phase: room.phase, qi: room.qi, total: room.total, team: p.team,
      pickOk: room.phase === 'lobby' ? (c => [0, 1, 2, 3].map(t => t === p.team || canPick(c, t)))(await teamCounts(db, room.code, p.seat)) : null, answered, choice: answered ? p.choice : null, items: jp(p.items, []), rules: RULES };
    if (room.phase === 'question') {
      out.q = JSON.parse(room.q); out.remain = Math.max(0, room.qstart + room.dur - now); out.dur = room.dur;
      out.score = p.score - (answered ? p.pts : 0);
      out.frozen = frzLeft(room)[p.team];
      out.dbl = p.dbl === room.qi; out.cut = p.cut === room.qi ? cutOf(room.answer, p.seat, room.qi) : null;
      out.teamsLeft = [0, 1, 2, 3].filter(k => k !== p.team);
      out.land = jp(room.land, {}); out.shield = jp(room.shield, {});
    } else {
      out.score = p.score;
      if (room.qi >= 0) {
        out.q = JSON.parse(room.q); out.answer = room.answer; out.ok = answered ? !!p.ok : false; out.pts = answered ? p.pts : 0; out.streak = answered && p.ok ? p.streak : 0;
        out.gain = p.gq === room.qi ? p.gi : null; out.cap = jp(room.cap, null);
      }
      const ps = await allPlayers(room.code);
      out.rank = ps.filter(x => x.score > p.score).length + 1; out.n = ps.length;
      out.teams = teamTotals(room, ps);
    }
    return J(out);
  }

  if (path === 'answer' && req.method === 'POST') {
    const room = await getRoom(body.code); if (!room) return J({ error: 'gone' }, 404);
    if (room.phase !== 'question' || room.qi !== +body.qi) return J({ error: 'closed' }, 409);
    const elapsed = now - room.qstart; if (elapsed > room.dur + 1500) return J({ error: 'closed' }, 409);
    const p = await db.prepare('SELECT * FROM players WHERE code=? AND seat=?').bind(room.code, +body.seat).first();
    if (!p || p.token !== body.token) return J({ error: 'kicked' }, 403);
    if (p.aq === room.qi) return J({ ok: true, dup: true });
    if (frzLeft(room)[p.team] > 300) return J({ error: 'frozen' }, 409);
    const cfg = JSON.parse(room.cfg), mult = (cfg.levels[p.seat - 1] || 10) / 10, choice = +body.choice, ok = choice === room.answer;
    const pts = ok ? Math.round((500 + 500 * Math.max(0, 1 - elapsed / room.dur)) * mult * (p.dbl === room.qi ? 2 : 1) * (jp(room.q, {}).hard ? RULES.HARD_MULT : 1)) : 0;
    const streak = ok ? p.streak + 1 : 0;
    let items = jp(p.items, []), gq = p.gq, gi = p.gi;
    if (ok && streak % RULES.ITEM_EVERY === 0 && items.length < RULES.ITEM_MAX) {  // 連對送道具
      gi = ITEMS[Math.floor(Math.random() * ITEMS.length)]; items = [...items, gi]; gq = room.qi;
    }
    await db.prepare('UPDATE players SET aq=?, choice=?, pts=?, ok=?, score=score+?, streak=?, items=?, gq=?, gi=? WHERE code=? AND seat=? AND aq<>?')
      .bind(room.qi, choice, pts, ok ? 1 : 0, pts, streak, JSON.stringify(items), gq, gi, room.code, p.seat, room.qi).run();
    return J({ ok: true });
  }

  // 使用道具卡（作答前）
  if (path === 'use' && req.method === 'POST') {
    const room = await getRoom(body.code); if (!room) return J({ error: 'gone' }, 404);
    if (room.phase !== 'question' || room.qi !== +body.qi) return J({ error: '這題已經結束了' }, 409);
    const p = await db.prepare('SELECT * FROM players WHERE code=? AND seat=?').bind(room.code, +body.seat).first();
    if (!p || p.token !== body.token) return J({ error: 'kicked' }, 403);
    if (p.aq === room.qi) return J({ error: '已經作答了' }, 409);
    const items = jp(p.items, []), it = body.item, i = items.indexOf(it);
    if (i < 0) return J({ error: '你沒有這張卡' }, 400);
    if ((it === 'cut' && p.cut === room.qi) || (it === 'dbl' && p.dbl === room.qi)) return J({ error: '這題已經用過了' }, 409);
    const ev = jp(room.ev, []), e0 = { qi: room.qi, item: it, seat: p.seat, name: p.name, team: p.team };
    const land = jp(room.land, {}), shield = jp(room.shield, {}), mir = jp(room.mir, [-1, -1, -1, -1]);
    const ups = [];  // 要寫回 rooms 的欄位
    if (it === 'ice') {
      const t = Math.floor(+body.target);
      if (!(t >= 0 && t <= 3) || t === p.team) return J({ error: '請選別的隊伍' }, 400);
      const frz = jp(room.frz, [0, 0, 0, 0]);
      if (frz[t] > now) return J({ error: '那一隊已經被冰凍了' }, 409);
      let hit = t;
      if (mir[t] === room.qi) { hit = p.team; mir[t] = -1; e0.reflected = true; ups.push(['mir', mir]); }  // 反射卡：冰凍彈回去
      frz[hit] = now + RULES.ICE_MS; ups.push(['frz', frz]); e0.target = t;
    } else if (it === 'shield') {
      const sy = String(body.target || '');
      if (land[sy] !== p.team) return J({ error: '只能保護自己隊的格子' }, 400);
      if (shield[sy]) return J({ error: '這格已經有保護了' }, 409);
      shield[sy] = 1; ups.push(['shield', shield]); e0.cell = sy;
    } else if (it === 'boom') {
      const sy = String(body.target || ''), owner = land[sy];
      if (owner == null || owner === p.team) return J({ error: '請選別隊的格子' }, 400);
      if (shield[sy]) return J({ error: '這格有惰性氣體保護，炸不掉' }, 409);
      e0.cell = sy; e0.target = owner;
      if (mir[owner] === room.qi) { mir[owner] = -1; e0.blocked = true; ups.push(['mir', mir]); }  // 反射卡擋下
      else { delete land[sy]; ups.push(['land', land]); }
    } else if (it === 'mirror') {
      if (mir[p.team] === room.qi) return J({ error: '你們隊這題已經有反射了' }, 409);
      mir[p.team] = room.qi; ups.push(['mir', mir]);
    }
    ev.push(e0);
    items.splice(i, 1);
    await db.batch([
      db.prepare(`UPDATE players SET items=?${it === 'cut' ? ', cut=?' : it === 'dbl' ? ', dbl=?' : ''} WHERE code=? AND seat=?`)
        .bind(...(it !== 'cut' && it !== 'dbl' ? [JSON.stringify(items)] : [JSON.stringify(items), room.qi]), room.code, p.seat),
      db.prepare('UPDATE rooms SET ev=? WHERE code=?').bind(JSON.stringify(ev.slice(-30)), room.code),
      ...ups.map(([k, v]) => db.prepare(`UPDATE rooms SET ${k}=? WHERE code=?`).bind(JSON.stringify(v), room.code)),
    ]);
    return J({ ok: true, cut: it === 'cut' ? cutOf(room.answer, p.seat, room.qi) : null, ev: e0 });
  }

  if (path === 'host') {
    const code = req.method === 'GET' ? url.searchParams.get('code') : body.code, key = req.method === 'GET' ? url.searchParams.get('key') : body.key;
    const room = await getRoom(code); if (!room) return J({ error: 'gone' }, 404);
    if (room.key !== key) return J({ error: 'forbidden' }, 403);
    if (req.method === 'POST') {
      const a = body.action;
      if (a === 'question') {
        const q = JSON.stringify(body.q || {}); if (q.length > 6000) return J({ error: 'too big' }, 400);
        await db.prepare("UPDATE rooms SET phase='question', qi=?, q=?, answer=?, qstart=?, dur=?, el=?, frz='[0,0,0,0]' WHERE code=?")
          .bind(+body.qi, q, +body.answer, now, Math.max(5000, Math.min(60000, +body.dur || 15000)), String(body.el || ''), room.code).run();
      } else if (a === 'reveal') {
        if (room.phase === 'question' && room.rq !== room.qi) await settle(db, room);  // 只結算一次
        await db.prepare("UPDATE rooms SET phase='reveal' WHERE code=?").bind(room.code).run();
      } else if (a === 'board' || a === 'end') {
        await db.prepare('UPDATE rooms SET phase=? WHERE code=?').bind(a, room.code).run();
      } else if (a === 'kick') {
        await db.prepare('DELETE FROM players WHERE code=? AND seat=?').bind(room.code, +body.seat).run();
      } else return J({ error: 'bad action' }, 400);
    }
    const r2 = await getRoom(code);
    const ps = await allPlayers(room.code);
    const showAns = r2.phase !== 'question';
    return J({
      phase: r2.phase, qi: r2.qi, total: r2.total, remain: r2.phase === 'question' ? Math.max(0, r2.qstart + r2.dur - now) : 0, dur: r2.dur,
      rules: RULES, pos: POS, land: jp(r2.land, {}), shield: jp(r2.shield, {}), teams: teamTotals(r2, ps), frozen: frzLeft(r2), ev: jp(r2.ev, []).filter(e => e.qi === r2.qi), cap: jp(r2.cap, null),
      players: ps.map(p => { const an = p.aq === r2.qi && r2.qi >= 0; return { seat: p.seat, name: p.name || '', team: p.team, score: p.score, answered: an, choice: showAns && an ? p.choice : null, ok: showAns && an ? !!p.ok : null, pts: showAns && an ? p.pts : 0 }; }),
    });
  }
  return J({ error: 'not found' }, 404);
}

// 公布答案時結算：佔領地盤、全隊答對加成
async function settle(db, room) {
  const ps = (await db.prepare('SELECT * FROM players WHERE code=?').bind(room.code).all()).results;
  const land = jp(room.land, {}), tb = jp(room.tb, [0, 0, 0, 0]), shield = jp(room.shield, {});
  const saves = jp(room.ev, []).filter(e => e.qi === room.qi && e.item === 'save');
  const stat = [0, 1, 2, 3].map(k => {
    const ms = ps.filter(p => p.team === k), n = ms.length;
    const c0 = ms.filter(p => p.aq === room.qi && p.ok).length, c = Math.min(n, c0 + saves.filter(e => e.team === k).length), pts = ms.reduce((s, p) => s + (p.aq === room.qi ? p.pts : 0), 0);
    return { k, n, c, c0, rate: n ? c / n : 0, avg: n ? pts / n : 0 };
  });
  // 答對率最高的隊佔領這題的元素；同分比這題平均得分
  const best = stat.filter(s => s.c > 0).sort((a, b) => b.rate - a.rate || b.avg - a.avg)[0];
  const cap = { qi: room.qi, el: room.el, team: null, from: null, link: 0, full: [], rate: stat.map(s => ({ n: s.n, c: s.c, saved: s.c - s.c0 })) };
  if (best && room.el && POS[room.el]) {
    cap.team = best.k; cap.from = land[room.el] ?? null;
    if (cap.from != null && cap.from !== best.k && shield[room.el]) cap.blocked = true;  // 惰性氣體保護，搶不走
    else if (cap.from !== best.k) {
      land[room.el] = best.k;
      cap.link = Object.keys(land).some(e => e !== room.el && land[e] === best.k && adj(e, room.el)) ? RULES.LINK_PTS : 0;
      tb[best.k] += cap.link;
    } else cap.same = true;
  }
  stat.forEach(s => { if (s.n >= 2 && s.c === s.n) { tb[s.k] += RULES.FULL_PTS; cap.full.push(s.k); } });
  await db.prepare('UPDATE rooms SET land=?, tb=?, cap=?, rq=? WHERE code=?').bind(JSON.stringify(land), JSON.stringify(tb), JSON.stringify(cap), room.qi, room.code).run();
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await api(req, env, url); } catch (e) { return J({ error: String(e && e.message || e) }, 500); }
    }
    return env.ASSETS.fetch(req);
  },
};
