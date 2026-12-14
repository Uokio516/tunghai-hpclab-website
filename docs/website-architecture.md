# HPC Lab 網站架構與維護手冊

更新：2026-10-11。**成員名單目前由管理者直接維護姓名與就學年月**，請先看[現行名單流程](member-directory.md)。既有邀請與個人資料模組保留作相容用途，不再作為公開名單來源。接手開發另見[交接手冊](handoff-2026-10-08.md)；硬體覆蓋現況另見 [exporter-rollout-2026-10-03.md](exporter-rollout-2026-10-03.md)。

`/projects` 的八個展示項目集中在 `src/data/projects.ts`，頁面結構在 `src/components/pages/ProjectsPage.tsx`，樣式在 `src/index.css`，圖片在 `public/images/projects/`。網球分析與 TrackGuard 圖片依使用者截圖重製，頁面有示意標籤；其餘圖片是海報整理過的系統截圖。新增項目時請填寫中英文標題、說明、圖片替代文字與來源類型，並避免把截圖數值誤寫成即時狀態。A1 海報原稿另存於桌面 `HPC-Lab-Posters/Source/`，不在網站部署映像中。

## 1. 系統邊界

```mermaid
flowchart LR
  Browser[瀏覽器 React / Vite] -->|同源 /api| Site[網站 Express · 2 replicas]
  Site --> Prom[既有獨立 Prometheus · 原 8 台]
  Site --> Collector[exporter-collector · 其餘可接入節點]
  Collector --> Exporters[GPU / node / Jetson exporter]
  Site --> Inventory[映像中的清冊與叢集 JSON]
  Site --> History[歷史服務 · 1 replica]
  History -->|每分鐘 GET /api/gpus| Site
  History --> PVC[SQLite PVC · 30 天]
  Site --> Members[成員服務 · 1 replica]
  Members --> MemberPVC[SQLite + WebP 頭像 PVC]
```

網站映像 `your-dockerhub-user/hpc-lab:latest` 同時包含前端、Express 與歷史服務程式。線上 `hpc-lab-site` 為 2 個副本；歷史資料由獨立的 `hpc-lab-history` 單一寫入者保存。瀏覽器不直接連接 Prometheus、exporter、歷史服務或叢集內部位址。

成員資料由獨立的 `hpc-lab-members` 單一寫入者保存；網站 2 個副本只透過內部 token 代理請求，不能把帳號、照片或 SQLite 寫進網站原有 hostPath。管理者須另以 `ADMIN_PASSWORD` 驗證；網站不發送邀請郵件，管理者自行轉交連結。詳見 [成員表單規格](member-profile-form.md)。

| 層次 | 主要檔案 | 職責與修改入口 |
| --- | --- | --- |
| 路由與首頁 | `src/App.tsx` | 路由表、首頁 Hero、首頁即時摘要與聯絡表單。新增頁面時在路由表與 `src/lib/constants.ts` 的選單同步登記。 |
| 共用導覽 | `src/components/layout/Navigation.tsx`、`MenuOverlay.tsx`、`Footer.tsx` | 頂部導覽、手機選單、明暗主題及頁尾。全站 bar 由同一元件輸出。 |
| 多語介面 | `src/lib/locale.tsx`、各頁元件、`src/data/*.ts` | `LocaleProvider` 提供 `zh-TW`／`en` 和 `t(中文,英文)`；導覽列切換後存於瀏覽器 `hpclab-language`，並更新 `<html lang>`。新固定文案應補齊兩種語言；資料模組有 `descriptionEn` 等欄位時同步維護。成員自行填寫的自由文字與論文原題保留原文，研究方向等固定選項只翻譯顯示標籤，不改資料庫值。 |
| 算力監控 | `src/components/GpuFleet.tsx`、`MonitoringChrome.tsx` | 5 秒輪詢、精簡節點卡片、篩選、詳情側欄、歷史圖表。`?machine=<清冊 ID>` 可直接開啟節點。 |
| 叢集資訊 | `src/components/Infrastructure.tsx` | 讀取帶日期的叢集快照；不能把快照當作即時監控。 |
| 靜態內容 | `src/data/*.ts`、`src/components/pages/*.tsx`、`public/images/` | 研究、專案、成員、論文、新聞等資料與頁面。新增內容優先編輯資料模組。教授肖像是 `public/images/professor-yang.jpg`，來源為東海大學官方簡歷，於 `PeoplePage.tsx` 顯示原始長寬比。`/research` 轉至首頁研究區。 |
| 視覺系統 | `src/index.css`、`src/styles/home-live.css`、`src/styles/fleet.css`、`src/components/ResearchNetwork3D.tsx` | 全站共用色彩留在 `index.css`，首頁即時區和節點監控各有獨立樣式模組。首次造訪預設暗色，手動選擇存於 `hpclab-theme`，淺色使用柔和紙色；內容頁與頁尾共用主題變數。動畫須支援 `prefers-reduced-motion`。 |
| 背景音樂 | `src/components/AmbientAudio.tsx`、`src/styles/ambient-audio.css` | 全站共用的四首原創 Web Audio 編曲，曲目資料與節奏在 `TRACKS` 中管理。使用者按下播放後才建立音訊圖；切歌淡入淡出且切頁保持播放。音量與所選曲目保存在瀏覽器，無外部音訊檔或串流。 |
| HTTP API | `server.ts` | 公開 API、資料淨化、原 Prometheus 查詢、聯絡表單與歷史服務代理。新 API 先定義輸入驗證與輸出白名單。 |
| Exporter 採集 | `exporter-collector.ts`、`gpu-telemetry.ts`、`exporter-targets.default.json` | 私有目標每 5 秒採集，依機器 ID 合併 CPU/GPU 遙測；地址只留伺服器。 |
| 歷史資料 | `tools/history-service.ts`、`tools/monitoring-history.yaml` | 每分鐘從公開安全的 `/api/gpus` 取樣，單寫入 SQLite，保留 30 天；透過網站 API 查詢。 |
| 成員資料 | `member-service.ts`、`src/components/pages/MemberPortal.tsx`、`src/components/AvatarCropDialog.tsx`、`MemberAdminPage.tsx`、`PeoplePage.tsx`、`MemberDetailPage.tsx`、`src/lib/memberProfiles.ts`、`src/styles/members.css`、`tools/monitoring-members.yaml` | 邀請、帳號、個人表單、頭像裁切、可點入的公開名冊與學歷經歷；不需逐筆審核，資料持久化在獨立 PVC。 |
| 清冊與快照 | `tools/build-inventory.py`、`probe-inventory.py`、`finalize-inventory.py`、`build-cluster-status.py` | 原始清冊、連線探測、容量去重、叢集快照。完整重跑方式見 [tools/README.md](../tools/README.md)。 |
| Exporter 管理 | `tools/exporters/` | 安裝、目標產生、受限轉送、GPU 叢集 DaemonSet。安裝與覆蓋範圍見 [README.md](../tools/exporters/README.md)。 |

`App.tsx` 仍包含首頁 Hero、研究區與聯絡區；維護時應依上述邊界新增模組，不再把監控或新內容頁塞回這個檔案。`GpuFleet.tsx` 目前是一個頁面模組；若繼續增加詳情功能，可按 `overview`、`detail`、`history` 拆成子元件，保持同一份節點資料型別與採樣判斷。

## 2. 公開路由與 API

| 路徑 | 用途 | 資料性質 |
| --- | --- | --- |
| `/` | 實驗室首頁、真實算力摘要、研究入口 | 監控摘要每 15 秒更新；其餘為內容資料。 |
| `/gpus` | 節點清單、目前狀態、單機歷史 | 前端每 5 秒取得 API；逾 120 秒採樣不當作即時。 |
| `/infrastructure` | 叢集與虛擬化資源 | 有 `updatedAt` 的盤點快照。 |
| `/projects`、`/people`、`/publications`、`/news`、`/contact` | 內容頁 | 成員讀目錄 API；論文讀 `/api/publications` 的每週同步快取，其餘由 `src/data/` 或聯絡 API 提供。 |
| `/people/:id` | 公開成員個人頁 | 只從已同意公開的成員 API 載入資料；本人撤回或管理者撤下後不顯示詳情。 |
| `/join/:invite`、`/member/login`、`/member/me`、`/member/reset/:reset` | 受邀成員啟用、登入、修改資料及重設密碼 | 邀請制；連結由管理者自行發送。 |
| `/admin/members` | 建立名冊邀請、管理身分及緊急撤下／恢復公開 | 需 `ADMIN_PASSWORD`；管理密碼只在頁面記憶體。 |
| `/research` | 舊網址相容 | 轉至 `/#research`，不保留重複頁面。 |

`PeoplePage.tsx` 的 RGB 技能由成員在 `/member/me` 設定，訪客只看展示、無法切換；一般帳號上限一個，帳號 ID 1 上限兩個。成員可選研究方向或自訂文字，移除並儲存即關閉。設定由 `member-service.ts` 驗證後存入成員 SQLite，樣式位於 `src/styles/members.css`。若成員資料庫重建並重新編號，須檢查帳號 ID 1 的特例。首頁漂浮算力球在 `src/App.tsx` 的 `LiveComputeCore`，以即時 GPU 負載控制亮度。

| API | 用途 |
| --- | --- |
| `GET /api/gpus` | 合併 Prometheus、獨立 exporter、裝置清冊與 TCP 存活探測；提供最新 GPU/CPU/RAM 及總量。 |
| `GET /api/lab-inventory` | 僅公開可顯示的清冊機器。 |
| `GET /api/cluster-status` | 讀取 `updatedAt` 較新的叢集快照。 |
| `GET /api/monitoring/history/:machineId?hours=24` | 經網站代理歷史服務；只接受白名單時間範圍與安全 ID。 |
| `POST /api/contact` | 寫入聯絡表單 SQLite。`/api/messages` 是需管理者授權的後台 API。 |
| `POST /api/internal/exporter-telemetry` | 筆電等無法拉取的設備用 HTTPS push；需 Secret 中的 token。 |
| `/api/members/*` | 網站代理獨立成員服務；公開名冊只含已同意且未被撤下的資料，成員儲存後立即更新。登入使用 HttpOnly cookie，`/admin/*` 另檢查 `X-Admin-Password`。 |

## 3. 資料定義與安全約束

- **容量的來源是清冊**：實體主機只計一次；GPU 直通客體不重複計；`display-only` 和 Jetson `edge` 不併入一般 GPU 總量。探測不到、已移走的機器不顯示、不計算容量。
- **狀態有三層**：exporter／Prometheus 有效採樣可顯示使用率；TCP 可達只顯示「連線正常」；離線保留最後回應時間。`null` 是未知，不等於 0%。超過 120 秒的 GPU/CPU 採樣不能畫成即時值。
- **MIG**：整卡 `util` 不可用時顯示原因與切片配置；切片容量不當成使用率。一張實體 A100 仍只計一張 GPU。
- **歷史**：歷史服務從啟用後才開始記錄，按分鐘保存平均 GPU 使用率、CPU、RAM、在線狀態。空白區間維持空白，不回填或插值。查詢範圍 1/6/24/168/720 小時，保留 30 天。
- **敏感資料**：清冊試算表 N/O 欄是帳密，解析器只讀至第 13 欄；不得輸出到 repo、日誌或瀏覽器。`ip`、`ports`、exporter URL、instance、push token、管理密碼都不得進入公開 API。`ADMIN_PASSWORD` 未設時後台拒絕登入。
- **成員與頭像**：身分只允許碩一、碩二、實驗室畢業學長姊（內部值 `master1`、`master2`、`alumni`）。畢業成員從年份與上／下學期下拉選單填寫，後端驗證相同選項；公開卡片由 `memberGraduation.ts` 組合標示，舊資料缺學期時只顯示年份。邀請 token、密碼與 session token 以雜湊形式保存；密碼用 scrypt。頭像在 `AvatarCropDialog.tsx` 由瀏覽器裁切正方形，確認後才傳送；原圖限制 5 MB、至少 200×200，傳送時為 640×640 且不含原始 metadata，後端仍驗證並轉 640×640 WebP。公開 API 不含信箱、同意欄位或未同意公開的資料。資料與照片分別同意，成員儲存後直接更新公開頁；撤回同意後立即下架，管理者可緊急撤下或恢復。服務啟動時會將舊 `pending` 且有公開同意的資料轉為公開，不會恢復 `hidden` 資料。
- **RGB 技能**：`Profile.rgbBadges` 存 `{ kind: "custom" | "interest", value }` 陣列；後端驗證文字長度、研究方向必須已選、不可重複，並依帳號 ID 限制一般成員最多一個、ID 1 最多兩個。成員在 `/member/me` 修改與移除，`/people` 只讀公開 API 呈現，訪客無切換權限。未含欄位的舊 ID 1 資料沿用既有 AI 網站文字；一旦儲存明確空陣列即停止沿用。動態效果遵守 `prefers-reduced-motion`。

## 4. 本機開發與驗證

```powershell
npm ci
npm run dev
npm run lint
npm run build
node --import tsx tools/verify-exporter-collector.mjs
node tools/verify-exporter-api.mjs
node tools/verify-gpu-monitoring.mjs
node tools/verify-member-service.mjs
```

本機未設定 `PROMETHEUS_URL` 或 exporter 目標時，`/api/gpus` 可以回 503；前端版型檢查可用測試假資料攔截 API。歷史服務可單獨以 `npx tsx tools/history-service.ts` 啟動，指定 `HISTORY_SOURCE_URL`、`HISTORY_DB_PATH`、`PORT`；正式環境由 `tools/monitoring-history.yaml` 設定。任何測試都不要回傳或記錄設備帳密／內網地址。

## 5. 部署與回復

1. 盤點有變動時，先照 [tools/README.md](../tools/README.md) 重產 `lab-inventory.default.json` 與 `cluster-status.default.json`；不要使用舊的 `collect-cluster-status.sh`，其 schema 不相容。
2. `npm run lint`、`npm run build` 與相關驗證通過後，`docker build -t your-dockerhub-user/hpc-lab:latest .`、`docker push your-dockerhub-user/hpc-lab:latest`。
3. 用 `kubectl --kubeconfig <kubeconfig> apply -f tools/monitoring-history.yaml` 部署歷史服務，並在網站 Deployment 設定 `HISTORY_SERVICE_URL=http://hpc-lab-history:3001`。再 rollout restart `hpc-lab-site`。
   成員服務啟用時，先建立含 `MEMBER_SERVICE_TOKEN`（至少 32 字元）的 Kubernetes Secret，再套用 `tools/monitoring-members.yaml`；網站 Deployment 設 `MEMBER_SERVICE_URL=http://hpc-lab-members:3002`，並從同一 Secret 注入 `MEMBER_SERVICE_TOKEN`。不要在 repo 或命令輸出寫出 token。成員 PVC 要備份 SQLite 與 avatars；回復映像時保留 PVC。
4. 若更新了 `member-service.ts`，也要 rollout restart `hpc-lab-members`。核對兩個網站 Pod、歷史 Pod 與成員 Pod 的 **imageID digest** 都等於剛推送的 digest；確認 Ready、`/api/gpus`、`/api/members/public`、`/api/monitoring/history/<有效 ID>` 和首頁。Pod selector 分別是 `app=hpc-lab`、`app=hpc-lab-history`、`app=hpc-lab-members`。
5. 出問題時回復到前一個已驗證 digest 並重啟 Deployment。歷史 PVC 不要刪除；同一份記錄仍可供回復後的網站讀取。

`k8s-deploy.yaml` 是較早的參考清單，仍寫 1 replica、未含目前的執行環境變數；**不要直接套用覆蓋線上 Deployment**。2026-10-08 盤點時網站 2 replicas 位於 `site-master1`，歷史與成員服務位於 `site-worker2`；聯絡表單 SQLite 使用網站原有 hostPath。實際節點和映像 digest 應重新查詢，不應照抄此快照。監控歷史改用單一寫入者與 PVC，沒有寫入網站原有 hostPath，也不修改 Rancher Monitoring／Prometheus 抓取設定。`local-path` PVC 綁定單一節點，若該節點故障，歷史服務須等儲存卷恢復才能繼續；網站即時監控仍可獨立運作。
