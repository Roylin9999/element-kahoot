// 803 元素搶答（Kahoot 式）後端：Cloudflare Worker，資料存在 D1（綁定名稱 DB）
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const rid = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
let ready = false;
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS rooms(code TEXT PRIMARY KEY, key TEXT, cfg TEXT, phase TEXT, qi INTEGER, total INTEGER, q TEXT, answer INTEGER, qstart INTEGER, dur INTEGER, created INTEGER)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS players(code TEXT, seat INTEGER, token TEXT, team INTEGER, score INTEGER DEFAULT 0, streak INTEGER DEFAULT 0, aq INTEGER DEFAULT -1, choice INTEGER, pts INTEGER DEFAULT 0, ok INTEGER DEFAULT 0, PRIMARY KEY(code, seat))`),
  ]);
  try { await db.prepare('ALTER TABLE players ADD COLUMN name TEXT').run(); } catch (e) { /* 已經有這欄 */ }
  ready = true;
}
// 設定碼裡的等級 → 得分倍率（1=×1、2=×1.5、3=×2）
const MULT = { 1: 1, 2: 1.5, 3: 2 };
const digits = s => String(s || '').replace(/[^0-4]/g, '').split('').map(Number);

async function api(req, env, url) {
  const db = env.DB;
  if (!db) return J({ error: '後端還沒綁定 D1 資料庫（變數名稱要叫 DB）' }, 500);
  await init(db);
  const path = url.pathname.replace(/^\/api\//, '');
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  const now = Date.now();
  const getRoom = code => db.prepare('SELECT * FROM rooms WHERE code=?').bind(String(code || '')).first();

  if (path === 'create' && req.method === 'POST') {
    const old = now - 2 * 86400000;
    await db.batch([
      db.prepare('DELETE FROM players WHERE code IN (SELECT code FROM rooms WHERE created<?)').bind(old),
      db.prepare('DELETE FROM rooms WHERE created<?').bind(old),
    ]);
    const cfg = { levels: digits(body.levels).map(x => Math.min(x, 3)), teams: digits(body.teams), size: Math.max(4, Math.min(40, +body.size || 24)) };
    let code;
    for (let i = 0; i < 20; i++) { code = String(1000 + Math.floor(Math.random() * 9000)); if (!(await getRoom(code))) break; }
    const key = rid(12);
    await db.prepare('INSERT INTO rooms(code,key,cfg,phase,qi,total,created) VALUES(?,?,?,?,?,?,?)').bind(code, key, JSON.stringify(cfg), 'lobby', -1, Math.max(1, Math.min(50, +body.total || 15)), now).run();
    return J({ code, key });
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
    if (p) {
      if (p.token === body.token) {
        const team = room.phase === 'lobby' ? pick : p.team;  // 比賽開始後就不能換隊
        await db.prepare('UPDATE players SET name=?, team=? WHERE code=? AND seat=?').bind(name, team, room.code, seat).run();
        return J({ token: p.token, team, seat, name });
      }
      return J({ error: '這個座號已經有人加入了。如果是你本人換了平板，請老師在主持台把這個座號移除後再加入。' }, 409);
    }
    const team = pick, token = rid(10);
    await db.prepare('INSERT INTO players(code,seat,token,team,name) VALUES(?,?,?,?,?)').bind(room.code, seat, token, team, name).run();
    return J({ token, team, seat, name });
  }

  if (path === 'state' && req.method === 'GET') {
    const room = await getRoom(url.searchParams.get('code')); if (!room) return J({ error: 'gone' }, 404);
    const seat = +url.searchParams.get('seat');
    const p = await db.prepare('SELECT * FROM players WHERE code=? AND seat=?').bind(room.code, seat).first();
    if (!p || p.token !== url.searchParams.get('token')) return J({ error: 'kicked' }, 403);
    const answered = p.aq === room.qi && room.qi >= 0;
    const out = { phase: room.phase, qi: room.qi, total: room.total, team: p.team, answered, choice: answered ? p.choice : null };
    if (room.phase === 'question') {
      out.q = JSON.parse(room.q); out.remain = Math.max(0, room.qstart + room.dur - now); out.dur = room.dur;
      out.score = p.score - (answered ? p.pts : 0);
    } else {
      out.score = p.score;
      if (room.qi >= 0) { out.q = JSON.parse(room.q); out.answer = room.answer; out.ok = answered ? !!p.ok : false; out.pts = answered ? p.pts : 0; out.streak = answered && p.ok ? p.streak : 0; }
      const r = await db.prepare('SELECT COUNT(*) AS c FROM players WHERE code=? AND score>?').bind(room.code, p.score).first();
      const n = await db.prepare('SELECT COUNT(*) AS c FROM players WHERE code=?').bind(room.code).first();
      out.rank = r.c + 1; out.n = n.c;
      const ts = await db.prepare('SELECT team, ROUND(AVG(score)) AS s FROM players WHERE code=? GROUP BY team').bind(room.code).all();
      out.teams = [0, 0, 0, 0]; ts.results.forEach(t => out.teams[t.team] = Math.round(t.s));  // 隊伍分數 = 隊員平均（各隊人數不同）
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
    const cfg = JSON.parse(room.cfg), mult = MULT[cfg.levels[p.seat - 1]] || 1, choice = +body.choice, ok = choice === room.answer;
    const pts = ok ? Math.round((500 + 500 * Math.max(0, 1 - elapsed / room.dur)) * mult) : 0;
    await db.prepare('UPDATE players SET aq=?, choice=?, pts=?, ok=?, score=score+?, streak=? WHERE code=? AND seat=? AND aq<>?')
      .bind(room.qi, choice, pts, ok ? 1 : 0, pts, ok ? p.streak + 1 : 0, room.code, p.seat, room.qi).run();
    return J({ ok: true });
  }

  if (path === 'host') {
    const code = req.method === 'GET' ? url.searchParams.get('code') : body.code, key = req.method === 'GET' ? url.searchParams.get('key') : body.key;
    const room = await getRoom(code); if (!room) return J({ error: 'gone' }, 404);
    if (room.key !== key) return J({ error: 'forbidden' }, 403);
    if (req.method === 'POST') {
      const a = body.action;
      if (a === 'question') {
        const q = JSON.stringify(body.q || {}); if (q.length > 6000) return J({ error: 'too big' }, 400);
        await db.prepare("UPDATE rooms SET phase='question', qi=?, q=?, answer=?, qstart=?, dur=? WHERE code=?").bind(+body.qi, q, +body.answer, now, Math.max(5000, Math.min(60000, +body.dur || 15000)), room.code).run();
      } else if (a === 'reveal' || a === 'board' || a === 'end') {
        await db.prepare('UPDATE rooms SET phase=? WHERE code=?').bind(a, room.code).run();
      } else if (a === 'kick') {
        await db.prepare('DELETE FROM players WHERE code=? AND seat=?').bind(room.code, +body.seat).run();
      } else return J({ error: 'bad action' }, 400);
    }
    const r2 = await getRoom(code);
    const ps = await db.prepare('SELECT seat, name, team, score, streak, aq, choice, pts, ok FROM players WHERE code=? ORDER BY seat').bind(room.code).all();
    const showAns = r2.phase !== 'question';
    return J({
      phase: r2.phase, qi: r2.qi, total: r2.total, remain: r2.phase === 'question' ? Math.max(0, r2.qstart + r2.dur - now) : 0, dur: r2.dur,
      players: ps.results.map(p => { const an = p.aq === r2.qi && r2.qi >= 0; return { seat: p.seat, name: p.name || '', team: p.team, score: p.score, answered: an, choice: showAns && an ? p.choice : null, ok: showAns && an ? !!p.ok : null, pts: showAns && an ? p.pts : 0 }; }),
    });
  }
  return J({ error: 'not found' }, 404);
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
