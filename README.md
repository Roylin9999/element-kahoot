# 803 元素搶答（Kahoot 式即時搶答）

- `index.html`：學生加入頁＋老師主持台（網址後面加 `#host` 會直接進主持台）
- `_worker.js`：後端（Cloudflare Pages 進階模式），資料存在 D1
- `img/`：原子偵探與四隊角色插圖

## 部署（Cloudflare Pages + D1）
1. Cloudflare 後台 → Storage & Databases → D1 → Create，名稱 `element-kahoot`。
2. Workers & Pages → Create → Pages → Connect to Git → 選這個儲存庫。Build command 留空，Build output directory 填 `/`。
3. 專案 → Settings → Bindings → Add → D1 database，Variable name 填 `DB`，選 `element-kahoot`。
4. Deployments → 最新一筆 → Retry deployment。

資料表會在第一次有人開房間時自動建立，不用手動下 SQL。超過兩天的舊房間會自動清掉。
