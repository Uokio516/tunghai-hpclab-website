# 東海大學高效能計算實驗室官網（HPC Lab Website）

東海大學資訊工程學系高效能計算實驗室（指導教授：楊朝棟）的官方網站。

線上網址：<https://hpclab.thu.edu.tw>

這份 README 是整個專案的入口。第一次接觸的人先讀「我想做某件事，該看哪裡」這一節，再依需要往下讀。更細的內容在 `docs/` 裡，最後一節有完整索引。

---

## 目錄

1. [我想做某件事，該看哪裡](#1-我想做某件事該看哪裡)
2. [網站有哪些頁面](#2-網站有哪些頁面)
3. [系統架構](#3-系統架構)
4. [專案資料夾結構](#4-專案資料夾結構)
5. [在自己電腦上跑起來](#5-在自己電腦上跑起來)
6. [測試](#6-測試)
7. [協作流程（GitLab 分支與合併）](#7-協作流程gitlab-分支與合併)
8. [部署到正式站](#8-部署到正式站)
9. [GPU 主機自行註冊（接新機器）](#9-gpu-主機自行註冊接新機器)
10. [算力監控頁的資料從哪來](#10-算力監控頁的資料從哪來)
11. [安全規則（一定要遵守）](#11-安全規則一定要遵守)
12. [權限與交接清單](#12-權限與交接清單)
13. [常見問題](#13-常見問題)
14. [文件索引](#14-文件索引)
15. [English summary](#15-english-summary)

---

## 1. 我想做某件事，該看哪裡

| 我想要… | 怎麼做 |
| --- | --- |
| 把一台新的 GPU 主機接上 `/gpus` | 不用改程式。拿協作者金鑰登入 <https://hpclab.thu.edu.tw/nodes>，照 <https://hpclab.thu.edu.tw/nodes/guide> 的六個步驟做。見[第 9 節](#9-gpu-主機自行註冊接新機器)。 |
| 讓 AI agent 幫忙接主機 | 把 <https://hpclab.thu.edu.tw/agent/guide.md> 交給 agent，它照著做就好。 |
| 改主機的名稱或所在空間 | 在 `/nodes`（協作者）或 `/admin/nodes`（管理者）按該主機的鉛筆圖示。 |
| 改網頁上的文字、專案、新聞、論文 | 改 `src/data/` 底下對應的資料檔，見[第 4 節](#4-專案資料夾結構)。 |
| 改版面或新增頁面 | 頁面在 `src/components/pages/`，路由在 `src/App.tsx`。 |
| 提交修改給網站管理者 | 開分支、推到 GitLab、發 Merge Request，見[第 7 節](#7-協作流程gitlab-分支與合併)。 |
| 部署到正式站 | 只有持有部署權限的人能做，見[第 8 節](#8-部署到正式站)。 |
| 了解整個系統怎麼接在一起 | 看[第 3 節](#3-系統架構)，再讀 [docs/website-architecture.md](docs/website-architecture.md)。 |
| 接手維護整個網站 | 先讀[第 12 節](#12-權限與交接清單)，再讀 [docs/handoff-2026-10-08.md](docs/handoff-2026-10-08.md)。 |

---

## 2. 網站有哪些頁面

### 公開頁面

| 網址 | 內容 |
| --- | --- |
| `/` | 首頁：研究方向、即時算力摘要、聯絡表單 |
| `/gpus` | **算力監控**：每台節點的 GPU／CPU／記憶體即時狀態，每 5 秒更新。可用「空間」按鈕依位置分類（例如 ST430 機房、圖書館機房），上方四張統計卡會跟著切換；網址帶 `?place=空間名稱` 可以直接分享某個空間的畫面，帶 `?machine=ID` 可直接打開某台機器的詳情。 |
| `/infrastructure` | **運算基礎設施**：CubeCOS／OpenStack、Proxmox、備份伺服器的盤點快照（有標日期，不是即時資料） |
| `/projects` | 研究系統與專案展示 |
| `/people`、`/people/:id` | 成員名冊與個人頁（成員自行填寫、同意公開才顯示） |
| `/publications` | 論文列表（每週自動同步） |
| `/news`、`/contact`、`/games` | 新聞、聯絡、小遊戲 |
| `/nodes/guide` | **GPU 節點設定指南**：接新主機的六步驟教學 |

### 需要登入的頁面

| 網址 | 誰能用 | 用途 |
| --- | --- | --- |
| `/nodes` | 協作者（用協作者金鑰登入） | 管理**自己裝的** GPU 主機：新增、改名稱與位置、隱藏、刪除；產生註冊碼 |
| `/admin` | 網站管理者（管理密碼） | 後台首頁、聯絡表單留言 |
| `/admin/nodes` | 網站管理者 | 管理**所有** GPU 主機、註冊碼、協作者金鑰 |
| `/admin/members` | 網站管理者 | 成員邀請、身分、緊急撤下 |
| `/member/login`、`/member/me` | 實驗室成員 | 成員登入、修改自己的公開資料 |

### 給程式用的端點

| 端點 | 用途 |
| --- | --- |
| `GET /api/gpus` | 算力監控頁的全部資料（已淨化，不含任何 IP） |
| `GET /api/cluster-status` | 叢集快照 |
| `GET /agent/install.sh`、`/agent/install.ps1` | GPU 主機一行安裝腳本（Linux／Windows） |
| `GET /agent/guide.md` | 給 AI agent 的接入說明 |
| `POST /api/agent/enroll`、`/report`、`/deregister` | GPU 主機註冊、回報、自行移除（主機上的程式自動呼叫，不用手動打） |

完整 API 列表見 [docs/website-architecture.md](docs/website-architecture.md) 第 2 節。

---

## 3. 系統架構

```mermaid
flowchart LR
  Browser[瀏覽器] -->|HTTPS 同源 /api| Site[網站 hpc-lab-site<br/>Express · 2 副本]
  Site --> Prom[Prometheus<br/>原有 8 台]
  Site --> Collector[exporter-collector<br/>其餘可直接連的節點]
  Agents[自行註冊的 GPU 主機<br/>hpclab-agent] -->|HTTPS 主動回報| Site
  Site --> DB[(SQLite<br/>聯絡表單、GPU 節點註冊)]
  Site --> Inventory[設備清單快照<br/>lab-inventory.default.json]
  Site --> History[歷史服務 · 1 副本]
  Site --> Members[成員服務 · 1 副本]
```

- **前端**：React 19 + TypeScript + Vite，React Router 分頁，Tailwind CSS，3D 用 Three.js／React Three Fiber。
- **後端**：`server.ts`（Express，用 `tsx` 直接執行 TypeScript）。負責提供網頁、所有 `/api`、代理監控資料。瀏覽器**不會**直接連到 Prometheus、exporter 或任何內網位址。
- **資料**：網站本身的 SQLite（聯絡表單、GPU 節點註冊）放在 Kubernetes 主機的 hostPath，**兩個網站副本共用同一個檔案**；GPU 節點註冊模組每 3 秒重讀一次，讓兩個副本同步。歷史監控和成員資料各有獨立服務與 PVC。
- **執行環境**：Docker 映像 `your-dockerhub-user/hpc-lab:latest`，跑在實驗室自架的 Kubernetes（RKE2）叢集 `default` namespace，前面有 TLS ingress。

---

## 4. 專案資料夾結構

```text
.
├── server.ts                 # Express 後端：所有 API、監控資料合併、靜態檔
├── node-registry.ts          # GPU 主機自行註冊（註冊碼、主機 token、協作者金鑰）
├── exporter-collector.ts     # 直接向各節點 exporter 拉資料
├── gpu-telemetry.ts          # GPU 遙測格式處理
├── member-service.ts         # 成員服務（獨立部署）
├── publication-sync.ts       # 論文每週同步
├── agent/                    # 裝在 GPU 主機上的回報程式
│   ├── hpclab_agent.py       #   回報程式本體（只用 Python 標準函式庫）
│   ├── install.sh            #   Linux 一行安裝腳本（/agent/install.sh）
│   ├── install.ps1           #   Windows 一行安裝腳本（/agent/install.ps1）
│   └── GUIDE.md              #   給 AI agent 的說明（/agent/guide.md）
├── src/
│   ├── App.tsx               # 路由表、首頁
│   ├── components/
│   │   ├── GpuFleet.tsx      # /gpus 算力監控頁
│   │   ├── Infrastructure.tsx# /infrastructure
│   │   ├── layout/           # 導覽列、選單、頁尾
│   │   └── pages/            # 各內容頁、/nodes、/admin/nodes、/nodes/guide
│   ├── data/                 # ★ 網站文字內容：專案、新聞、研究方向…改內容先來這裡
│   ├── lib/                  # 多語（locale.tsx）、共用工具
│   └── styles/               # 各頁樣式（fleet.css 是監控頁）
├── public/images/            # 圖片
├── tools/                    # 盤點腳本、驗證測試、exporter 安裝工具
├── docs/                     # 詳細文件（見第 14 節）
├── lab-inventory.default.json    # 設備清單快照（位置、規格；含內網位址，只放私有 GitLab）
├── cluster-status.default.json   # 叢集快照
├── exporter-targets.default.json # exporter 目標（含內網位址，只放私有 GitLab）
├── Dockerfile
└── .env.example              # 環境變數範本
```

**改內容的原則**：文字資料優先改 `src/data/*.ts`，不要寫死在頁面元件裡。新的固定文案要同時寫中文和英文（用 `t("中文", "English")`）。

---

## 5. 在自己電腦上跑起來

需要：Node.js 20、Git。Windows 建議用 Git Bash 或 PowerShell。

```bash
git clone https://git.thu.edu.tw/hpc1/hpclab-website.git
cd hpclab-website
npm ci
cp .env.example .env        # 本機測試用，ADMIN_PASSWORD 隨便設一個
npm run dev                 # 打開 http://localhost:3000
```

本機沒有連到實驗室的監控服務，所以 `/gpus` 可能顯示「資料暫時無法讀取」或 `/api/gpus` 回 503，這是正常的，不代表前端壞掉。想看監控頁版面，可以在本機用測試工具註冊假主機（見第 6 節的 `tools/fake-nvidia-smi.py`）。

環境變數說明都寫在 `.env.example` 裡。**`.env` 絕對不要 commit。**

---

## 6. 測試

送出修改前至少跑這三個：

```bash
npm run lint      # TypeScript 型別檢查
npm run build     # 確認能建置
git diff          # 確認只改到你要改的檔案
```

依修改範圍再跑對應的測試：

| 改了什麼 | 跑這個 |
| --- | --- |
| GPU 節點註冊、agent、`/nodes` | `node tools/verify-node-registry.mjs`（用假的 nvidia-smi 模擬驅動更新、卡死、換卡等 34 種情況） |
| 監控頁、`/api/gpus` | `node tools/verify-gpu-monitoring.mjs` |
| exporter 採集 | `node --import tsx tools/verify-exporter-collector.mjs`、`node tools/verify-exporter-api.mjs` |
| 成員功能 | `npm run test:members`、`node tools/verify-member-service.mjs` |
| 論文同步 | `npm run test:publications` |

---

## 7. 協作流程（GitLab 分支與合併）

正式的程式碼在 **GitLab：`https://git.thu.edu.tw/hpc1/hpclab-website`**（私有）。`main` 分支代表正式站目前的程式。

**不要直接推 `main`。** 請照這個流程：

```bash
git checkout main && git pull
git checkout -b feature/簡短說明      # 例如 feature/news-2027-01
# …修改、測試（第 6 節）…
git add <改到的檔案>
git commit -m "說明這次改了什麼"
git push -u origin feature/簡短說明
```

接著在 GitLab 網頁上對 `main` 發 **Merge Request**，寫清楚改了什麼、怎麼測的、有沒有截圖。網站管理者看過後合併並部署。

注意事項：

- **推上 GitLab 不等於上線。** 目前沒有自動部署（CI/CD），合併後由持有部署權限的人手動部署（第 8 節）。
- commit 前確認沒有夾帶 `.env`、金鑰、密碼、kubeconfig、IP 位址或真實姓名。
- 網站上不放學生本名；範例、測試資料、placeholder 一律用代稱（例如「協作者A」「教安組-1」）。
- Windows 使用者：`agent/`、`*.sh`、`*.py` 由 `.gitattributes` 強制 LF 換行，請不要改成 CRLF，否則 Linux 主機上的安裝腳本會壞掉。

GitHub 上另有一份**去識別化的公開版**，由網站管理者用私有工具同步，不接受直接推送；請一律以 GitLab 為準。

---

## 8. 部署到正式站

只有持有 **Docker Hub 推送權限** 和 **網站部署用 kubeconfig** 的人能做。流程：

```bash
# 1. 測試通過（第 6 節）

# 2. 改到資料庫結構時，先備份線上 SQLite（方法見 docs/handoff-2026-10-08.md「重新備份與還原」）

# 3. 建置並推送映像（一定要加這兩個參數，叢集是 amd64）
docker build --platform linux/amd64 --provenance=false -t your-dockerhub-user/hpc-lab:latest .
docker push your-dockerhub-user/hpc-lab:latest       # 記下輸出的 digest: sha256:…

# 4. 重新啟動網站
kubectl -n default rollout restart deployment hpc-lab-site
kubectl -n default rollout status  deployment hpc-lab-site --timeout=240s

# 5. 確認兩個 Pod 都換成剛推的版本（imageID 的 sha256 要和第 3 步一樣）
kubectl -n default get pods -o custom-columns='NAME:.metadata.name,IMAGE:.status.containerStatuses[0].imageID' | grep hpc-lab-site

# 6. 打開網站檢查：/、/gpus、/nodes、/api/gpus
```

- 剛重啟的十幾秒內網站可能回 502，等 Pod 起來就好。
- `docker push` 偶爾遇到 Docker Hub 502，重推一次即可；**推送失敗時不要 rollout**，否則只會重啟舊版。
- 出問題時回到上一個確認過的 digest 再重啟，**不要刪除任何 PVC 或 hostPath 資料**。
- `k8s-deploy.yaml` 是早期參考檔，**不要拿來 apply**，會覆蓋掉線上設定。
- 改了 `member-service.ts` 或 `tools/history-service.ts` 時，另外重啟 `hpc-lab-members`／`hpc-lab-history`。

---

## 9. GPU 主機自行註冊（接新機器）

讓實驗室或合作單位的 GPU 主機**不用改程式、不用開防火牆、不用固定 IP**就能出現在 `/gpus`。

**流程（協作者）：**

1. 向網站管理者索取**協作者金鑰**（`hpc_` 開頭，私訊給，不要貼到群組）。
2. 登入 `/nodes` → 按「新增節點」→ 產生註冊碼，頁面會給一行安裝指令。
3. 在 GPU 主機上執行那行指令：Linux 用 sudo，Windows 在「以系統管理員身分執行」的 PowerShell 貼上（Windows 版會自動下載程式專用的 Python，以 SYSTEM 排程工作執行）。`--place` 填所在空間（例如「教安組」），會變成 `/gpus` 上的空間分類按鈕。
4. `sudo hpclab-agent status` 確認，約 10 秒內 `/gpus` 就會出現，不需要管理者核准。

詳細步驟與疑難排解：<https://hpclab.thu.edu.tw/nodes/guide>；給 AI agent 的版本：<https://hpclab.thu.edu.tw/agent/guide.md>。

**設計重點（交接時要知道的）：**

- 主機上的程式主動用 HTTPS 回報，網站不需要連進主機。
- 顯示卡型號由程式每次讀 `nvidia-smi` 自動回報，**刻意不開放手動修改**，換卡、加卡會自動更新。名稱和空間可以在管理頁改。
- 更新 NVIDIA 驅動但還沒重開機時，頁面顯示「驅動已更新，待重開機」，CPU／記憶體照常回報；重開後自動恢復，不用重裝。
- `nvidia-smi` 卡住會在 4 秒後被中止；網路斷線會自動退避重試。
- 每台主機有自己的 token，網站只存雜湊值。協作者只能看到和管理自己裝的主機。
- 公開頁面只顯示 GPU 編號（例如 4090-3）和空間，不顯示主機名稱或 IP。

完整維運手冊（撤銷金鑰、刪除主機、修改程式時的注意事項）：[docs/node-registry.md](docs/node-registry.md)。

---

## 10. 算力監控頁的資料從哪來

`/gpus` 合併五個來源，同一台機器只算一次：

1. **Prometheus**：最早接入的 8 台。
2. **exporter-collector**：網站直接向其他節點的 exporter 拉資料。
3. **自行註冊的主機**：第 9 節的 agent 主動回報。
4. **設備清單**（`lab-inventory.default.json`）：還沒裝監控的機器，只做連線探測（顯示「連線正常」）。
5. **總務處運算設備**（`thu-ga.ts`）：四台 DGX Spark、一台 MIC-743、一台 Windows 工作站，由合作方維護的唯讀 API 提供（`https://partner-api.example/api/gpus`）。後端每 30 秒讀一次，超過 90 秒沒更新就清掉即時數值、只留設備清單；對方連不到時其他來源照常。金鑰放在 Kubernetes Secret `thu-ga-api`（環境變數 `THU_GA_API_KEY`），不進程式碼、不傳到瀏覽器。GB10、Thor 是 CPU/GPU 共用記憶體，頁面標「統一記憶體」，不算進獨立顯存。測試：`node tools/verify-thu-ga.mjs`。**這六台不要再裝 agent**，否則會重複計算。

容量（GPU 張數、顯存、記憶體）以設備清單為準：虛擬機的直通卡不重複計算，顯示用的內顯和 Jetson 不算進 GPU 總數。超過 120 秒沒更新的數值不當作即時值。

原有機器的「空間」來自設備清單的位置欄位，要改得改清單再部署（清單含內網位址，只在私有 GitLab）。盤點腳本的用法見 [tools/README.md](tools/README.md)，exporter 安裝見 [tools/exporters/README.md](tools/exporters/README.md)。

---

## 11. 安全規則（一定要遵守）

1. **任何公開頁面和 API 都不能出現內網 IP、port、exporter 網址、token 或密碼。** 新增 API 時先想清楚輸出哪些欄位。
2. **不要 commit 機密**：`.env`、kubeconfig、SSH 金鑰、管理密碼、協作者金鑰、註冊碼。
3. **網站上不出現學生本名**，包括後台、placeholder、範例和測試資料。
4. 協作者金鑰、註冊碼、部署憑證**只用私訊傳**，不要貼到群組、issue 或截圖。外流時到 `/admin/nodes` 停用後重發。
5. `lab-inventory.default.json`、`exporter-targets.default.json` 含內網位址，**只能放在私有 GitLab**，不能出現在公開版 GitHub。
6. 不要在線上資料庫上做實驗；要測試先在本機或備份上做。

---

## 12. 權限與交接清單

| 項目 | 目前狀態 | 交接時要做的事 |
| --- | --- | --- |
| GitLab 專案 | `hpc1/hpclab-website`，私有 | 把接手者加為 Maintainer |
| Docker Hub 映像 | `your-dockerhub-user/hpc-lab`，在**原管理者個人帳號**下 | ⚠️ 交接前要搬到實驗室帳號或組織，並更新部署設定裡的映像名稱 |
| 部署權限 | 網站專用 kubeconfig（只能更新網站相關 Deployment） | 由叢集管理者重新產生後私下交付，舊的撤銷 |
| 網站管理密碼 | Kubernetes 環境變數 `ADMIN_PASSWORD` | 交接時更換 |
| 協作者金鑰 | `/admin/nodes` 管理 | 不再合作的人在頁面上停用 |
| 線上資料 | 網站 hostPath SQLite、歷史服務 PVC、成員服務 PVC | 交接前完整備份一次（方法見交接手冊） |
| 總務處 API | 合作方自架的 `partner-api.example`，金鑰在 Secret `thu-ga-api` | ⚠️ 外部依賴：對方伺服器停了，這六台會顯示無資料（網站其他部分不受影響）。交接時確認聯絡窗口；換金鑰時更新 Secret 後 rollout restart |

完整交接步驟：[docs/handoff-2026-10-08.md](docs/handoff-2026-10-08.md)。

---

## 13. 常見問題

**推上 GitLab 了，網站怎麼沒變？**
推送和合併不會自動部署，要有人照第 8 節部署。

**`/gpus` 某台顯示「驅動已更新，待重開機」？**
那台主機更新了 NVIDIA 驅動但還沒重開機。重開機就會恢復，不用重裝任何東西。

**某台顯示「連線正常」但沒有數字？**
那台只有做連線探測，還沒裝監控程式。用第 9 節的方式裝 agent 就會有即時數字。

**本機 `/api/gpus` 回 503？**
本機沒有連到實驗室監控，正常。

**想讓原有機器在後台直接改空間？**
目前原有機器的空間來自設備清單檔，要改檔再部署；自行註冊的主機可以直接在 `/nodes` 改。

**協作者金鑰外流了？**
到 `/admin/nodes` →「協作者金鑰」停用，再產生一把新的。他已經裝好的主機會繼續回報。

---

## 14. 文件索引

| 文件 | 內容 |
| --- | --- |
| [docs/website-architecture.md](docs/website-architecture.md) | 網站架構與維護手冊：模組邊界、全部路由與 API、資料規則 |
| [docs/handoff-2026-10-08.md](docs/handoff-2026-10-08.md) | 交接手冊：備份還原、部署憑證、CI/CD 說明 |
| [docs/node-registry.md](docs/node-registry.md) | GPU 主機自行註冊的維運手冊 |
| [agent/GUIDE.md](agent/GUIDE.md) | 給協作者與 AI agent 的接入步驟 |
| [tools/README.md](tools/README.md) | 設備盤點、快照產生 |
| [tools/exporters/README.md](tools/exporters/README.md) | exporter 安裝與覆蓋範圍 |
| [docs/exporter-rollout-2026-10-03.md](docs/exporter-rollout-2026-10-03.md) | exporter 部署紀錄 |
| [docs/member-directory.md](docs/member-directory.md)、[docs/member-profile-form.md](docs/member-profile-form.md) | 成員名冊與個人資料表單 |
| [docs/publication-sync.md](docs/publication-sync.md) | 論文同步 |
| [docs/SPEC-a100-mig-telemetry.md](docs/SPEC-a100-mig-telemetry.md) | A100 MIG 監控規格 |
| [docs/games.md](docs/games.md) | 小遊戲頁 |

---

## 15. English summary

Official website of the High Performance Computing Lab, Department of Computer Science, Tunghai University (Prof. Chao-Tung Yang). Live at <https://hpclab.thu.edu.tw>.

- **Stack**: React 19 + TypeScript + Vite frontend; Express (`server.ts`, run with `tsx`) backend; SQLite; Docker image on a self-hosted RKE2 Kubernetes cluster.
- **Live GPU monitoring** (`/gpus`) merges Prometheus, a direct exporter collector, self-registered hosts and the lab's device inventory, with filters by space (room). Internal addresses never reach the browser.
- **Self-registering GPU hosts**: collaborators sign in at `/nodes` with a contributor key, generate an enrolment code and run a one-line installer; a small stdlib-only Python agent then reports over HTTPS. Guide: `/nodes/guide`; agent-readable guide: `/agent/guide.md`.
- **Run locally**: `npm ci && cp .env.example .env && npm run dev` (port 3000). Checks: `npm run lint`, `npm run build`, plus the scripts in section 6.
- **Contributing**: branch from `main` on the lab GitLab and open a merge request. Pushing does not deploy; a maintainer deploys manually (section 8).
- Never commit secrets, internal IP addresses or students' real names.

Developed with the assistance of Claude and GPT.
