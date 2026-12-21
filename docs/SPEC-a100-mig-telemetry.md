# A100 / MIG 遙測規格（給網站開發用）

2026-10-02　實機實測，非推論。

---

## 結論先講

**MIG 開啟時，GPU 使用率百分比「取不到」。** 這不是設定問題，是 NVML 的設計。
UI 不能依賴 `utilization.gpu`，否則 A100 那張卡會永遠是空值。

```
$ nvidia-smi --query-gpu=utilization.gpu,utilization.memory --format=csv
utilization.gpu [%], utilization.memory [%]
[N/A], [N/A]
```

⚠️ **即使整張卡只切成一片（`7g.40gb`），使用率照樣是 `[N/A]`。**
不是「切太細才測不到」，是只要 MIG 模式開著就沒有。

---

## 現在拿得到什麼

### 整卡層級（MIG 開啟時仍可用）

| 欄位 | 範例 | 說明 |
|---|---|---|
| `name` | `NVIDIA A100-PCIE-40GB` | |
| `memory.used` / `memory.total` | `249 MiB` / `40960 MiB` | 全卡加總 |
| `temperature.gpu` | `41` | |
| `power.draw` / `power.limit` | `40.71 W` / `250 W` | |
| `driver_version` | `580.178.04` | |
| **`utilization.gpu`** | **`[N/A]`** | **MIG 開啟時無法取得** |

### 每個 MIG 切片（`nvidia-smi` 的 MIG devices 表格）

```
GPU  GI  CI  MIG |   Shared Memory-Usage   | SM  | CE ENC DEC OFA JPG
 0    1   0   0  |  107MiB / 20096MiB      | 42  |  3   0   2   0   0     <- 3g.20gb
 0    5   0   1  |   71MiB /  9984MiB      | 28  |  2   0   1   0   0     <- 2g.10gb
 0   13   0   2  |   36MiB /  4864MiB      | 14  |  1   0   0   0   0     <- 1g.5gb
 0   14   0   3  |   36MiB /  4864MiB      | 14  |  1   0   0   0   0     <- 1g.5gb
```

**可取得**：GI/CI 編號、切片規格名稱、記憶體用量與容量、BAR1 用量、
配置到的 SM 數量、各類引擎數量（CE/ENC/DEC/OFA/JPG）。

⚠️ 表中的 `SM` 欄位是**配置到的 SM 數量**（靜態），不是使用率。
`42 / 28 / 14` 是切片大小，不會隨負載變動。

⚠️ `--query-mig-device=...` 在此驅動版本**不存在**（會報 option not recognized）。
要程式化取得切片資料，用 `nvidia-smi -q -x`（XML）解析，或改用 DCGM。

---

## 要真正的切片使用率 → 必須換成 DCGM

目前的 exporter 是 `nvidia_smi_*` 系列（從指標名稱判斷），拿不到 MIG 使用率。

真正的 per-instance 使用率要靠 **NVIDIA DCGM** 的 profiling 指標：

```
DCGM_FI_PROF_GR_ENGINE_ACTIVE     每個 GI/CI 的圖形引擎活躍比例
DCGM_FI_PROF_SM_ACTIVE            SM 活躍比例
DCGM_FI_PROF_DRAM_ACTIVE          記憶體頻寬活躍比例
```

需要安裝 `dcgm-exporter`（目前 A100 虛擬機上 **`dcgmi` 未安裝**）。

---

## 建議的 JSON 契約

讓 API 明確區分「有值」與「此裝置不支援」，不要用 `0` 或 `null` 混充：

```json
{
  "id": "a100-lib",
  "label": "A100 (圖書館)",
  "location": "LIS",
  "online": true,
  "gpus": [
    {
      "index": "0",
      "name": "NVIDIA A100-PCIE-40GB",
      "model": "A100-40GB",
      "driver": "580.178.04",
      "migEnabled": true,

      "util": null,
      "utilAvailable": false,
      "utilUnavailableReason": "mig-enabled",

      "memUsed": 261095424,
      "memTotal": 42949672960,
      "temp": 41,
      "power": 40.71,
      "powerLimit": 250,

      "migProfile": "3g.20gb + 2g.10gb + 1g.5gb x2",
      "migSlices": [
        { "giId": 1,  "ciId": 0, "profile": "3g.20gb", "sm": 42,
          "memUsed": 112197632, "memTotal": 21072379904 },
        { "giId": 5,  "ciId": 0, "profile": "2g.10gb", "sm": 28,
          "memUsed": 74448896,  "memTotal": 10468982784 },
        { "giId": 13, "ciId": 0, "profile": "1g.5gb",  "sm": 14,
          "memUsed": 37748736,  "memTotal": 5100273664 },
        { "giId": 14, "ciId": 0, "profile": "1g.5gb",  "sm": 14,
          "memUsed": 37748736,  "memTotal": 5100273664 }
      ]
    }
  ]
}
```

**`utilAvailable: false` 這個欄位是關鍵** —— 前端據此決定要畫使用率環圈，
還是改顯示別的。不要讓 `util: null` 被當成 0% 畫成空的圓環，那會讓人以為卡是閒置的。

---

## 前端建議怎麼呈現

A100 和其他消費卡**本質上要用不同的視覺語言**，因為資料維度不同：

| | 消費卡（2080 Ti、5090…） | A100（MIG 開啟） |
|---|---|---|
| 主要指標 | 使用率 % | **切片配置與記憶體佔用** |
| 適合的圖 | 圓環 / 折線 | **分割長條（顯示切片比例）** |
| 次要 | 記憶體、溫度、功耗 | 記憶體、溫度、功耗（這些都有） |

對 A100 建議呈現：

1. **切片配置圖** —— 一條 40 GB 的長條，依 `20 / 10 / 5 / 5` 比例分割，
   每段標上 profile 名稱。這比使用率更能表達「這張卡怎麼被切」。
2. **每片的記憶體佔用** —— 段內用深色填充表示 `memUsed / memTotal`。
3. **整卡的溫度與功耗** —— 這些有真實數值，可以照常顯示。
4. **使用率位置放一句說明**，例如「MIG 模式下不提供整卡使用率」，
   而不是畫一個永遠 0% 的圓環。

⚠️ 切片配置是**會變的**。同一張卡可以在 `7g.40gb`（整卡一片）、
`1g.5gb x7`（最細）、以及混合配置之間切換，切換需要清空工作負載。
UI 不應假設切片數固定。

---

## 目前狀態

A100 現在是 **`7g.40gb`（整卡一片）**，尚未加入 gpu-cluster（等圖書館對外 IP）。
加入後才會出現在叢集的 GPU 統計裡。

在那之前，網站若要顯示它，資料得另外從該主機取得，不能靠 Prometheus
（gpu-cluster 和 A100 目前都還沒有被 Prometheus 抓取）。
