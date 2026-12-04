# 藝樹館空拍報價工作台 — GitHub 自動更新版

以 VS Code 編輯原始碼，推送至 GitHub 的 `main` 分支後，GitHub Actions 會執行檢查、建置，再發布至 GitHub Pages。更新網站不需要重新購買網域或上傳 `dist`。

**先雙擊 `START_HERE.html` 閱讀完整第一次上線步驟。** 本套件尚未在你的 GitHub 帳號建立儲存庫或發布；請依指南完成設定。

## 本機預覽

使用 Node.js 24，在含 `package.json` 的資料夾開啟 VS Code 終端機：

```powershell
npm.cmd ci
npm.cmd run dev
```

開啟 http://127.0.0.1:5173 。第一次安裝後，日後通常只需 `npm.cmd run dev`。按 Ctrl+C 停止。macOS／Linux 將 `npm.cmd` 改成 `npm`。

## 第一次上線

1. 在自己的 GitHub 帳號建立新空白儲存庫，例如 `yishu-drone-quote`；不要沿用原有的下載網站儲存庫。
2. 免費個人帳號使用 Public 儲存庫；程式碼、預設費率與提交紀錄會公開。不要把實際案件、客戶資料或 API 金鑰加入儲存庫。
3. 將本專案完整原始碼推送到新儲存庫的 `main` 分支。必須包含 `.github/workflows/deploy.yml`、`package-lock.json` 與 `src`。
4. 在儲存庫 **Settings → Pages → Build and deployment → Source** 選擇 **GitHub Actions**。本專案需要 Vite 建置，請使用附帶的工作流程。
5. 開啟 **Actions → Deploy quotation site → Run workflow → main**；待 `build` 與 `deploy` 成功後，使用 **Settings → Pages** 或部署紀錄中的網址。

第一次推送早於 Pages 設定，可能先出現部署失敗；設定完成後重新執行即可。自動流程不需要自行建立 Personal Access Token，也不需要把 OpenAI／Google 金鑰加入 GitHub Secrets。

## 後續更新

1. 與協作者確認修改內容，在 VS Code 修改並儲存檔案。
2. 用 `npm.cmd run dev` 在本機確認畫面與計算。
3. 在專案終端機執行：

```powershell
git add .
git status
git commit -m "Update quotation settings"
git push
```

確認 `git status` 列出的都是你要公開的程式變更。**只儲存檔案不會更新網站；推送成功且 Actions 部署成功後，線上版本才更新。** `.gitignore` 會排除 `.env`、`node_modules`、`dist` 與專用 `cases`／`exports` 資料夾。

若你也曾在 GitHub 網頁修改程式，下一次開始本機工作前先執行 `git pull --ff-only`；若有衝突或推送被拒絕，先處理差異，不要用強制推送覆蓋版本。

## 可用功能與界線

| 功能 | GitHub Pages 展示版 |
| --- | --- |
| 匯入 KML／KMZ、合併邊界、計算面積 | 可用，檔案於瀏覽器解析 |
| 手動航高、高差、參考 GSD、估時 | 可用，屬規劃近似 |
| 時間費與面積費取高、方案比較 | 可用 |
| 儲存案件、JSON 備份、CSV、列印 PDF | 可用；案件留在目前網址與瀏覽器 |
| OpenAI 分析、Google 高程 API | 靜態展示版未啟用；需要另接後端 |
| 多人共用案件、登入或雲端資料庫 | 此版本未提供 |

預設費率只是示例。2000 m²、指定 10 分鐘、300 元／分及 2 元／m²，會取較高的 **4000 元**，未自動加入稅額或其他服務。

Google Earth 匯出的邊界不等於完整障礙資料；GSD 不等於模型實測精度。估時尚未用你的 DJI 實飛紀錄校準。完整功能及計算說明見 [docs/APP_GUIDE.md](docs/APP_GUIDE.md)。

## 公開版的資料與網路

KMZ 原檔不會由本程式上傳。開啟底圖時會向 OpenStreetMap 請求視野圖磚，字型亦使用外部字型服務。分享網站網址不會同步你的案件；換裝置或網址前，請先下載案件 JSON，再於新位置匯入。

原始碼的價格預設與演算法會隨 Public 儲存庫公開。個人費率及案件的瀏覽器變更不會自行寫回 GitHub。`.env.example` 只有範本，不含有效金鑰；真正 `.env` 僅留本機。不要使用 `VITE_` 變數放秘密，建置後會暴露於前端。

## 程式位置

| 檔案 | 用途 |
| --- | --- |
| `src/App.jsx` | 介面、表單、各工作分頁 |
| `src/App.css`、`src/index.css` | 樣式與列印排版 |
| `src/lib/estimation.mjs` | 時間、GSD、價格與條件檢查 |
| `src/lib/geometry.mjs` | KML／KMZ、面積與格網 |
| `src/lib/project.mjs` | 預設參數與瀏覽器案件儲存 |
| `.github/workflows/deploy.yml` | 推送 `main` 後自動檢查、建置、發布 |
| `vite.config.js` | 相對資產路徑及本機／展示模式 |
| `package-lock.json` | 固定依賴版本，必須保留並提交 |

## 開發命令

| 指令 | 用途 |
| --- | --- |
| `npm.cmd run dev` | 本機預覽與 GitHub Pages 相同的展示模式 |
| `npm.cmd test` | 幾何、估價與模擬 API 測試；不呼叫付費服務 |
| `npm.cmd run build` | 產生靜態展示版 `dist` |
| `npm.cmd run preview` | 預覽打包成果，網址依終端機顯示 |
| `npm.cmd run dev:local` | 選配本機 Node API；須自行設定 `.env` |
| `npm.cmd run build:local`、`npm.cmd start` | 本機 API 搭配本機正式打包檔 |

GitHub Actions 固定使用 `npm run build`，所以不會將本機 API 啟用到公開網站。GitHub Pages 只託管建置出的靜態檔案，不能執行 `server/start.mjs`。

## 後續正式服務

這份流程先供開發與會議原型。若將來作為持續營運的商業報價系統，應評估支援後端的託管平台，以及該平台的服務條款；GitHub Pages 對線上業務與 SaaS 有使用限制。原始碼仍可留在 GitHub，部署目的地可再變更。

## 官方參考

- [GitHub Pages 發布來源設定](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)
- [GitHub Pages 自訂工作流程](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages)
- [Vite 靜態部署](https://vite.dev/guide/static-deploy.html)
- [GitHub Pages 使用限制](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits)

工作流程的官方 Action 版本取自 2026-12-04 查閱的 Vite 部署文件，使用完整提交雜湊固定版本。
