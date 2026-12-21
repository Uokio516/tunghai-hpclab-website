# 把 GPU 主機接上實驗室官網 /gpus（給協作者與 AI agent）

這份文件可以直接交給 AI agent 照做。照順序執行，每一步都有「怎樣算成功」。
遇到文件沒寫到的狀況就停下來回報，不要自行修改官網、叢集或其他人的機器。

## 你會拿到什麼

- **協作者金鑰**：`hpc_` 開頭，管理者私訊給你。只能管理你自己裝的主機，不能貼到群組、不能寫進 git 或任何公開檔案。
- **管理頁**：<https://hpclab.thu.edu.tw/nodes> ，用協作者金鑰登入。

## 主機條件

逐項確認，任一項不符就先處理或回報：

```sh
systemctl --version | head -1          # 要有 systemd
python3 --version                      # 3.6 以上
nvidia-smi -L                          # 列得出每張 GPU（還沒裝驅動也能裝，只是先只回報 CPU／RAM）
curl -sI https://hpclab.thu.edu.tw | head -1   # 要有 HTTP 回應；不通的話問單位是否需要 proxy
sudo -v                                # 要有 sudo
```

不需要開防火牆、不需要固定 IP，主機也不會多開任何連接埠。

## 步驟一：在管理頁產生註冊碼

1. 打開 <https://hpclab.thu.edu.tw/nodes> ，輸入協作者金鑰登入。
2. 在「註冊碼」區填用途（例如「教安組」）、有效天數（或勾「不限天數」）、要裝幾台，按「產生註冊碼」。
3. 頁面會顯示 Linux 和 Windows 各一行安裝指令，**只顯示這一次**，立刻複製。同一個註冊碼兩種系統都能用。

成功：頁面出現 `curl -fsSL https://hpclab.thu.edu.tw/agent/install.sh | sudo sh -s -- --code ...`（Linux）和 `... install.ps1))) -Code ...`（Windows）。

## 步驟二：在每台主機執行安裝指令

把指令裡的 `主機名稱`、`位置` 換掉後執行：

```sh
curl -fsSL https://hpclab.thu.edu.tw/agent/install.sh | sudo sh -s -- --code 註冊碼 --name "教安組-1" --place "教安組"
```

- `--name`：只在管理頁顯示，用來分辨是哪台。公開頁面不會顯示，只會顯示 GPU 編號（例如 4090-3）。不要放 IP。
- `--place`：公開頁面上顯示的位置。
- 單位上網要走 proxy 時，加 `--proxy http://proxy主機:埠`。
- **顯示卡不用填**。程式會自己讀 nvidia-smi，換卡、加卡也會自動更新。

成功：最後幾行出現 `enrolled as node-xxxxxxxx ... now shown on the website` 和 `installed and running`。

### Windows 主機

開「以系統管理員身分執行」的 PowerShell（Windows PowerShell 5.1 即可），貼上：

```powershell
[Net.ServicePointManager]::SecurityProtocol='Tls12'; & ([scriptblock]::Create((irm https://hpclab.thu.edu.tw/agent/install.ps1))) -Code 註冊碼 -Name "教安組-W1" -Place "教安組"
```

- 參數是 `-Name`、`-Place`、`-Proxy`，意思同上。
- 第一次會從 python.org 下載程式專用的 Python 3.12（約 11 MB，鎖定版本並比對 SHA-256），裝在 `C:\Program Files\hpclab-agent`，不影響電腦上原本的 Python。主機要能連到 www.python.org。
- 以工作排程器的 SYSTEM 工作「HPC Lab Agent」執行：開機自動啟動、不用有人登入；每 5 分鐘檢查一次，停掉會自動再啟動。設定與 token 在 `C:\ProgramData\hpclab-agent`（只有 SYSTEM 和系統管理員能讀），紀錄在同資料夾的 `agent.log`。

成功：最後出現 `installed and running as the scheduled task "HPC Lab Agent"`。

## 步驟三：確認

```sh
sudo hpclab-agent status
```

Windows：開**新的**系統管理員 PowerShell，執行 `hpclab-agent status`（不用 sudo）。

成功時是這個樣子：

- `config` 顯示 `ok`
- `nvidia-smi` 顯示 `ok`，並列出每張卡
- `website` 顯示 `HTTP 200, approved`，或 `reachable; the service is already reporting (normal)`

然後打開 <https://hpclab.thu.edu.tw/gpus> ，約 10 秒內會看到新機器，數字每 5 秒更新。管理頁 /nodes 也會看到它「連線中」。

## 之後的日常

| 想做的事 | 怎麼做 |
| --- | --- |
| 改名稱、改位置 | /nodes 上按「改名稱」「設定位置」 |
| 暫時不想公開 | /nodes 按「暫時隱藏」，之後按「重新顯示」 |
| 主機要退役 | Linux 在主機上跑 `curl -fsSL https://hpclab.thu.edu.tw/agent/install.sh \| sudo sh -s -- --uninstall`；Windows 在系統管理員 PowerShell 跑安裝那行，把參數換成 `-Uninstall`。都會一併從官網刪除 |
| 主機已經壞掉、無法登入 | /nodes 按「刪除」 |
| 升級 agent | 在主機上重跑安裝指令，不用帶 `--code`，會保留原本的註冊 |
| 再加一台 | 用還有效的註冊碼，或在 /nodes 產生新的 |

## 出問題時

| 看到的狀況 | 意思 | 處理 |
| --- | --- | --- |
| 官網顯示「驅動已更新，待重開機」，status 顯示 `driver-mismatch` | 驅動更新後還沒重開機 | 重開機，之後自動恢復，不用重裝 |
| `nvidia-smi : no-driver` | 沒裝 NVIDIA 驅動 | 裝驅動；裝好後自動開始回報 GPU |
| `nvidia-smi : driver-unavailable` | 驅動沒有載入 | 通常是重開機或驅動安裝不完整 |
| `nvidia-smi : timeout` | nvidia-smi 卡住 | 多半要重開機 |
| 安裝時 `enrolment refused (HTTP 401)` | 註冊碼錯了、過期或用完 | 在 /nodes 產生新的 |
| `website : unreachable` | 主機連不到官網 | 先用 `curl -sI https://hpclab.thu.edu.tw` 測，可能要加 `--proxy` |
| `website : HTTP 401` | 這台已被撤銷或刪除 | 用新的註冊碼加 `--reenroll` 重裝 |
| `checksum mismatch` | 下載不完整 | 重跑一次 |

服務日誌：`journalctl -u hpclab-agent -n 50`（只記錄狀態變化，不含金鑰）。

## 規則

- 協作者金鑰和註冊碼只走私訊，不能貼在群組、git、截圖或給 agent 寫進檔案。外流的話告訴管理者停用。
- 這套只負責「把 GPU 數據送上官網」。不要為了它去改防火牆、驅動、叢集或官網程式。
- 官網程式碼的修改走學校 GitLab 的分支和合併請求，不要直接推 image 或改叢集。
