// 總務處運算設備（source "thu-ga"）：由合作方維護的唯讀 API，每 30 秒拉一次，
// 90 秒（或對方給的 expiresAt）後視為失效。這批是實體機，提供狀態查詢，不屬於機房
// 盤點；容量以這裡讀到的設備為準，另外加進 /api/gpus 的總數與 byPlace。
//
// 金鑰只在伺服器（環境變數 THU_GA_API_KEY），不寫進日誌、不傳到瀏覽器。
// 對方暫時連不到時保留上次的設備清單、清掉動態數值，其他來源照常更新。

type Num = number | null;
export type ThuGaGpu = {
  index: string; name: string; model: string; class: "consumer" | "datacenter";
  memoryType: "unified" | "dedicated" | null; vramGB: Num; unifiedMemoryGB: Num;
  sampledAt: string | null; utilAvailable: boolean; util: Num; busy: boolean | null; memoryHeld: boolean | null;
  memTotal: Num; memUsed: Num; temp: Num; power: Num;
};
export type ThuGaHost = {
  id: string; label: string; place: string; source: "thu-ga"; virtual: false; gpuSpec: string[];
  cpuThreads: Num; ramGB: Num; online: boolean | null; telemetryStatus: string;
  systemSampledAt: string | null; cpuPercent: Num; ramTotal: Num; ramUsed: Num; gpus: ThuGaGpu[];
};
export type ThuGaTotals = {
  machinesTracked: number; gpusTotal: number; gpusOnline: number; gpusBusy: number; hostsUp: number; hostsTotal: number;
  cpuThreadsTotal: number; ramTotalGB: number; vramTotalGB: number; unifiedMemoryGB: number;
  byPlace: Record<string, { machinesTracked: number; gpusTotal: number; vramTotalGB: number; cpuThreadsTotal: number; ramTotalGB: number; unifiedMemoryGB: number }>;
  gpuModels: { model: string; count: number; vramGB: number | null; unifiedMemoryGB: number | null }[];
};

const DEFAULT_URL = "https://partner-api.example/api/gpus";
const FRESH_MS = 120_000; // same rule as the page: older samples are not live

const finite = (v: unknown, min = -Infinity, max = Infinity): Num =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null;
const bool = (v: unknown): boolean | null => typeof v === "boolean" ? v : null;
const iso = (v: unknown): string | null => typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null;
// Display text from a third party: short, no IP addresses or links, no markup.
const text = (v: unknown, max = 60): string => {
  if (typeof v !== "string") return "";
  const s = v.replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, max);
  return /\b(?:\d{1,3}\.){3}\d{1,3}\b|https?:\/\/|[a-z0-9-]+\.[a-z]{2,}\//i.test(s) ? "" : s;
};

function cleanGpu(g: any, i: number): ThuGaGpu | null {
  if (!g || typeof g !== "object") return null;
  const model = text(g.model) || text(g.name);
  if (!model) return null;
  const memoryType = g.memoryType === "unified" || g.memoryType === "dedicated" ? g.memoryType : null;
  return {
    index: typeof g.index === "string" && /^\d{1,2}$/.test(g.index) ? g.index : String(i),
    name: text(g.name) || model, model, class: /GB10|Thor|A100|H100|L40/i.test(model) ? "datacenter" : "consumer",
    memoryType, vramGB: finite(g.vramGB, 0, 1024), unifiedMemoryGB: finite(g.unifiedMemoryGB, 0, 4096),
    sampledAt: iso(g.sampledAt), utilAvailable: g.utilAvailable === true, util: finite(g.util, 0, 1),
    busy: bool(g.busy), memoryHeld: bool(g.memoryHeld),
    memTotal: finite(g.memTotal, 0), memUsed: finite(g.memUsed, 0), temp: finite(g.temp, -50, 150), power: finite(g.power, 0, 5000),
  };
}

function cleanHost(m: any): ThuGaHost | null {
  if (!m || typeof m !== "object" || typeof m.id !== "string" || !/^thu-ga-[a-z0-9-]{1,40}$/.test(m.id)) return null;
  const label = text(m.label, 40);
  if (!label) return null;
  const gpus = (Array.isArray(m.gpus) ? m.gpus : []).slice(0, 16).map(cleanGpu).filter((g: ThuGaGpu | null): g is ThuGaGpu => !!g);
  const spec = (Array.isArray(m.gpuSpec) ? m.gpuSpec : []).slice(0, 16).map((s: unknown) => text(s)).filter(Boolean);
  const status = typeof m.telemetryStatus === "string" && /^[a-z-]{1,30}$/.test(m.telemetryStatus) ? m.telemetryStatus : "awaiting-data";
  return {
    id: m.id, label, place: text(m.place, 40) || "總務處", source: "thu-ga", virtual: false,
    gpuSpec: spec.length ? spec : gpus.map(g => g.model),
    cpuThreads: finite(m.cpuThreads, 0, 4096), ramGB: finite(m.ramGB, 0, 65536),
    online: bool(m.online), telemetryStatus: status, systemSampledAt: iso(m.systemSampledAt),
    cpuPercent: finite(m.cpuPercent, 0, 100), ramTotal: finite(m.ramTotal, 0), ramUsed: finite(m.ramUsed, 0), gpus,
  };
}

// The device list stays, live values go: used once the batch has expired.
function staticOnly(h: ThuGaHost): ThuGaHost {
  return { ...h, online: null, telemetryStatus: "awaiting-data", systemSampledAt: null, cpuPercent: null, ramUsed: null,
    gpus: h.gpus.map(g => ({ ...g, sampledAt: null, util: null, busy: null, memoryHeld: null, memUsed: null, temp: null, power: null })) };
}

export class ThuGaSource {
  private hosts: ThuGaHost[] = [];
  private expiresAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private failures = 0;
  readonly url: string;

  constructor(private key = process.env.THU_GA_API_KEY?.trim() ?? "", url = process.env.THU_GA_URL?.trim() || DEFAULT_URL,
    private intervalMs = Number(process.env.THU_GA_INTERVAL_MS) || 30_000, private now = () => Date.now()) {
    const u = new URL(url);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !local) throw new Error("THU_GA_URL must use HTTPS");
    this.url = u.toString();
  }

  get configured() { return !!this.key; }

  start() {
    if (!this.configured || this.timer) return;
    const tick = async () => { await this.poll(); this.timer = setTimeout(tick, this.intervalMs); this.timer.unref?.(); };
    void tick();
  }
  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; }

  async poll(): Promise<boolean> {
    try {
      const r = await fetch(this.url, {
        headers: { Authorization: `Bearer ${this.key}`, Accept: "application/json", "User-Agent": "hpclab-resources-site" },
        redirect: "error", signal: AbortSignal.timeout(10_000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d: any = await r.json();
      const expires = Date.parse(d?.expiresAt);
      if (d?.source !== "thu-ga" || d?.schemaVersion !== 1 || !Array.isArray(d?.machines) || !(expires > this.now())) throw new Error("invalid or expired snapshot");
      const seen = new Set<string>();
      const hosts = d.machines.slice(0, 64).map(cleanHost).filter((h: ThuGaHost | null): h is ThuGaHost => !!h && !seen.has(h.id) && !!seen.add(h.id));
      // A batch is replaced whole; an expiry further than 90 s out is capped.
      this.hosts = hosts;
      this.expiresAt = Math.min(expires, this.now() + 90_000);
      if (this.failures) console.log(`thu-ga: recovered after ${this.failures} failed polls`);
      this.failures = 0;
      return true;
    } catch (error) {
      // Log the reason once per outage, never the key or the response body.
      if (this.failures++ === 0) console.warn(`thu-ga: poll failed (${error instanceof Error ? error.message : "error"}); keeping the device list`);
      return false;
    }
  }

  /** Hosts for /api/gpus: live while the batch is valid, device list only after it expires. */
  view(): ThuGaHost[] {
    const live = this.now() < this.expiresAt;
    return live ? this.hosts : this.hosts.map(staticOnly);
  }

  totals(hosts = this.view()): ThuGaTotals {
    const now = this.now();
    const fresh = (s: string | null) => !!s && now - Date.parse(s) < FRESH_MS;
    const t: ThuGaTotals = { machinesTracked: 0, gpusTotal: 0, gpusOnline: 0, gpusBusy: 0, hostsUp: 0, hostsTotal: 0,
      cpuThreadsTotal: 0, ramTotalGB: 0, vramTotalGB: 0, unifiedMemoryGB: 0, byPlace: {}, gpuModels: [] };
    for (const h of hosts) {
      const vram = h.gpus.reduce((n, g) => n + (g.memoryType === "unified" ? 0 : g.vramGB ?? 0), 0);
      const unified = h.gpus.reduce((n, g) => n + (g.memoryType === "unified" ? g.unifiedMemoryGB ?? 0 : 0), 0);
      t.machinesTracked += 1; t.hostsTotal += 1; if (h.online === true) t.hostsUp += 1;
      t.gpusTotal += h.gpus.length; t.vramTotalGB += vram; t.unifiedMemoryGB += unified;
      t.cpuThreadsTotal += h.cpuThreads ?? 0; t.ramTotalGB += h.ramGB ?? 0;
      for (const g of h.gpus) {
        if (h.online !== true || !g.utilAvailable || !fresh(g.sampledAt)) continue;
        t.gpusOnline += 1;
        if (g.busy ?? (g.util ?? 0) >= 0.2) t.gpusBusy += 1;
      }
      const p = t.byPlace[h.place] ??= { machinesTracked: 0, gpusTotal: 0, vramTotalGB: 0, cpuThreadsTotal: 0, ramTotalGB: 0, unifiedMemoryGB: 0 };
      p.machinesTracked += 1; p.gpusTotal += h.gpus.length; p.vramTotalGB += vram; p.unifiedMemoryGB += unified;
      p.cpuThreadsTotal += h.cpuThreads ?? 0; p.ramTotalGB += h.ramGB ?? 0;
      for (const g of h.gpus) {
        const e = t.gpuModels.find(x => x.model === g.model);
        if (e) e.count += 1;
        else t.gpuModels.push({ model: g.model, count: 1, vramGB: g.memoryType === "unified" ? null : g.vramGB, unifiedMemoryGB: g.memoryType === "unified" ? g.unifiedMemoryGB : null });
      }
    }
    return t;
  }
}
