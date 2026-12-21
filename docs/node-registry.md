# GPU 主機自行註冊（RUNBOOK）

實驗室以外、網站連不進去的 GPU 主機（例如其他單位的機器），用一行指令自己接上 /gpus。
原本 14 台用 exporter 拉取的機器不走這套，維持原樣。

## 怎麼運作

- 主機上只裝一個 Python 標準庫程式 `agent/hpclab_agent.py` 和一個 systemd 服務 `hpclab-agent`，不開任何埠。
  每 5 秒執行一次 `nvidia-smi`、讀 `/proc`，用 HTTPS 推到 `/api/agent/report`。
- 主機用註冊碼註冊（`/api/agent/enroll`），網站發給它專屬 token；資料庫只存 token 的 SHA-256。
- 新主機是「等待核准」，管理者在 `/admin/nodes` 按核准才會公開。公開頁只顯示 GPU 編號（如 4090-2）和管理者設定的位置，不顯示主機名稱。
- 註冊資料存在網站 SQLite（`data/database.sqlite` 的 `agent_nodes`、`agent_enrol_codes`），不在 image 裡：新增主機不用重新部署。

## 新增一台主機

1. 管理者到 `/admin/nodes` →「產生註冊碼」（預設 7 天、5 台），複製安裝指令私下給安裝的人。
2. 安裝的人在主機上執行（需要 sudo、systemd、python3 ≥ 3.6、能連 https://hpclab.thu.edu.tw）：

   ```sh
   curl -fsSL https://hpclab.thu.edu.tw/agent/install.sh | sudo sh -s -- --code 註冊碼 --name "後台顯示名稱"
   ```

   需要 proxy 才能上網的單位加 `--proxy http://proxy:port`。
3. 管理者在 `/admin/nodes` 看到新主機、確認 GPU 數字正常後按「核准並顯示」，並設定位置。

## 協作者（不用管理密碼、不用核准）

- 管理者在 `/admin/nodes` 最下面「協作者金鑰」產生一把 `hpc_…` 金鑰，私訊給協作者（只顯示一次）。
- 協作者用金鑰登入 `/nodes`：自己產生註冊碼，改名、設定位置、隱藏、刪除**自己裝的**主機。
  看不到別人的主機、留言、成員資料，也碰不到 `/api/admin`。
- 協作者的註冊碼一律自動核准：主機一回報就出現在 /gpus。上限：同時 10 個有效註冊碼、每個最多 20 台、每人最多 30 台主機。
- 停用協作者金鑰時，他所有註冊碼一起失效；已安裝的主機繼續回報，要不要隱藏由管理者決定。
- 管理者自己的註冊碼預設要核准，產生時勾「自動核准」就跟協作者一樣直接公開。
- 給協作者（或他的 AI agent）的操作說明放在私有 hpclab-monitoring-ops 的 `handoff/GPU節點自行註冊-給協作者與agent.md`。

## 日常維運

| 情況 | 網站顯示 | 要做什麼 |
| --- | --- | --- |
| 主機更新 NVIDIA 驅動但還沒重開機 | 「驅動已更新，待重開機」，卡片保留，CPU/RAM 照常 | 主機重開機，之後自動恢復 |
| 換卡、加卡 | 規格自動更新（以 GPU UUID 辨識） | 不用做事 |
| nvidia-smi 卡住 | 「GPU 讀取異常」 | agent 4 秒後放棄，不會卡住服務；通常要重開機 |
| 主機關機或斷網 | 離線，保留最後規格 | 開機後服務自動起來 |
| 網站維護或重新部署 | — | agent 自動退避重試（最長 60 秒一次），恢復後自動補上 |
| token 外流或主機要停用 | — | `/admin/nodes` →「撤銷 token」，只影響那一台 |

在主機上診斷：`sudo hpclab-agent status`（設定、nvidia-smi、最後一次回報、網站回應）。
服務日誌：`journalctl -u hpclab-agent -n 50`（只記錄狀態變化，不記 token）。

升級 agent：在主機重跑同一行安裝指令（不用帶 `--code`），會保留原本的註冊。agent 不會自動更新自己。

移除：`curl -fsSL https://hpclab.thu.edu.tw/agent/install.sh | sudo sh -s -- --uninstall`，會同時從網站刪除這台的紀錄。

Windows：`agent/install.ps1`（網站 `/agent/install.ps1`）。系統管理員 PowerShell 執行 `[Net.ServicePointManager]::SecurityProtocol='Tls12'; & ([scriptblock]::Create((irm https://hpclab.thu.edu.tw/agent/install.ps1))) -Code 註冊碼 -Name 名稱 -Place 位置`，移除用 `-Uninstall`。它會下載 python.org 的 Python 3.12.10 embeddable 版（SHA-256 寫死在腳本裡，要升版時連同雜湊一起改）到 `C:\Program Files\hpclab-agent\python`，以 SYSTEM 排程工作「HPC Lab Agent」執行（開機啟動＋每 5 分鐘補啟動、失敗重試），設定在 `C:\ProgramData\hpclab-agent`（ACL 只給 SYSTEM 與 Administrators），紀錄 `agent.log` 超過 1 MB 自動輪替。腳本刻意只用 ASCII，因為 PowerShell 5.1 會讀錯沒有 BOM 的 UTF-8。

## 修改程式時

- 回報格式有版本號 `v: 1`（`AGENT_PROTOCOL`）。要改格式時讓伺服器同時接受舊版，不要讓已安裝的主機一起壞掉。
- `agent/` 與 `*.sh` 由 `.gitattributes` 固定為 LF；Windows 上用 CRLF 存檔會讓 `| sh` 失敗。
- 測試（不需要真的 GPU，用 `tools/fake-nvidia-smi.py` 模擬驅動不符、卡死、舊驅動、加卡等）：

  ```sh
  node tools/verify-node-registry.mjs
  ```
