# 803 元素搶答（Kahoot 式即時搶答）

- `public/index.html`：學生加入頁＋老師主持台（網址後面加 `#host` 會直接進主持台）
- `public/img/`：原子偵探與四隊角色插圖
- `src/worker.js`：後端（Cloudflare Worker），資料存在 D1
- `wrangler.toml`：部署設定（資料庫綁定）

## 部署（Cloudflare Workers + D1）
Cloudflare 的 Worker 已連到這個儲存庫，推送到 main 就會自動執行 `npx wrangler deploy` 更新。
資料表會在第一次有人開房間時自動建立。超過兩天的舊房間會自動清掉。
