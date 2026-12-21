import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "motion/react";
import { Activity, ArrowUpRight, Cpu, HardDrive, MapPin, Search, Server, X } from "lucide-react";
import { MonitoringChrome } from "./MonitoringChrome";
import { useLocale, type Language } from "../lib/locale";
import { adminHeaders } from "../lib/adminSession";
import { FleetIcon, fleetKind } from "./FleetIcon";

type Gpu = {
  index?: string; name?: string; model: string; class?: string; vramGB?: number | null;
  memUsed?: number | null; memTotal?: number | null; util?: number | null;
  utilAvailable?: boolean; sampledAt?: string | null; temp?: number | null;
  power?: number | null; powerLimit?: number | null; driver?: string;
  migEnabled?: boolean; migProfile?: string | null; migSlices?: { profile?: string }[];
  passthrough?: boolean;
  memoryType?: "unified" | "dedicated" | null; unifiedMemoryGB?: number | null;
  busy?: boolean | null; memoryHeld?: boolean | null;
};
type Host = {
  id: string; label: string; source?: string; location?: string; groupName?: string; place?: string; gpuSpec?: string[];
  type?: string; os?: string | null; cpu?: string | null; cpuThreads?: number | null;
  ramGB?: number | null; virtual?: boolean; edge?: boolean; monitored?: boolean;
  online: boolean | null; telemetryStatus?: string; checkedAt?: string | null;
  lastSeen?: string | null; latencyMs?: number | null;
  systemSampledAt?: string | null; cpuPercent?: number | null;
  ramUsed?: number | null; ramTotal?: number | null; gpus: Gpu[];
};
type Fleet = {
  updatedAt: string; prometheusStatus?: string;
  summary: { machinesTracked: number; gpusTotal: number; gpusOnline: number; gpusBusy: number;
    vramTotalGB: number; cpuThreadsTotal: number; ramTotalGB: number; edgeDevices: number;
    hostsUp: number; hostsTotal: number; unifiedMemoryGB?: number;
    byPlace?: Record<string, { machinesTracked: number; gpusTotal: number; vramTotalGB: number; cpuThreadsTotal: number; ramTotalGB: number; unifiedMemoryGB?: number }> };
  machines: Host[];
  inventory?: { machines: Host[] } | null;
};
type Sample = { at: number; online: number | null; gpuUtil: number | null; cpuPercent: number | null; ramPercent: number | null };
type History = { startedAt: number | null; points: Sample[] };
type Filter = "all" | "busy" | "issues" | "unmonitored";
const GB = 1024 ** 3;
const fresh = (stamp: string | null | undefined, now: number) => !!stamp && Number.isFinite(Date.parse(stamp)) && now - Date.parse(stamp) >= -30_000 && now - Date.parse(stamp) < 120_000;
const fmt = (value: number | null | undefined) => value == null ? "—" : `${Math.round(value)}%`;
const dateTime = (value: string | number | null | undefined, language: Language = "zh-TW") => value ? new Date(value).toLocaleString(language, { hour12: false }) : language === "en" ? "No record" : "尚無紀錄";
function inventoryText(value: string | null | undefined, language: Language) {
  if (!value || language !== "en") return value || "";
  return value
    .replaceAll("叢集實體節點", "Physical cluster node")
    .replaceAll("圖書館館長室", "Library Director's Office")
    .replaceAll("館長室", "Library Director's Office")
    .replaceAll("總務處", "General Affairs Office")
    .replaceAll("教安組", "Campus Security Section")
    .replaceAll(/圖書館\s*/g, "Library ")
    .replaceAll("研究室", "lab")
    .replaceAll("機房", "server room")
    .replaceAll("節點", "node")
    .replaceAll("實驗室", "lab")
    .replaceAll("虛擬機", "virtual machine")
    .replaceAll("工作站", "workstation")
    .replaceAll("伺服器", "server")
    .trim();
}

// Single-card compute order, fastest first. Cards not listed sort after these, and
// machines without a compute GPU go last.
const GPU_RANK = [/RTX\s*5090/i, /A100/i, /RTX\s*4090(?!\s*Laptop)/i, /RTX\s*5080/i, /GB10/i, /RTX\s*5070\s*Ti/i,
  /RTX\s*4070\s*Ti\s*SUPER/i, /Thor/i, /RTX\s*4070(?!\s*Ti)/i, /RTX\s*4090\s*Laptop/i, /RTX\s*3080/i, /RTX\s*4080\s*Laptop/i,
  /RTX\s*4060\s*Ti/i, /RTX\s*2080\s*Ti/i, /RTX\s*3060/i, /RTX\s*2060/i];
// The device list's model names, which are consistent ("RTX 4070 Ti SUPER", where the
// exporter reports "RTX4070TiS") and survive a failing exporter or a passthrough VM.
// Live telemetry is used only for machines the device list does not describe.
function gpuModels(host: Host) {
  if (host.gpuSpec?.length) return host.gpuSpec;
  return host.gpus.filter(g => g.class !== "display-only").map(g => g.model || g.name || "GPU");
}
function gpuRank(host: Host) {
  const ranks = gpuModels(host).map(model => {
    const i = GPU_RANK.findIndex(re => re.test(model));
    return i < 0 ? GPU_RANK.length : i;
  });
  return ranks.length ? Math.min(...ranks) : GPU_RANK.length + 1;
}
// Partner sources say "busy" themselves; otherwise 20 % utilization counts as computing.
const gpuBusy = (g: Gpu) => g.busy ?? (g.util ?? 0) >= .2;
const placeOf = (host: Host) => host.place || host.groupName || host.location || "";

function gpuLoad(host: Host, now: number): number | null {
  const live = host.gpus.filter(g => g.class !== "display-only" && g.utilAvailable !== false && fresh(g.sampledAt, now) && g.util != null).map(g => (g.util ?? 0) * 100);
  return live.length ? live.reduce((a, b) => a + b, 0) / live.length : null;
}
const isUnified = (g: Gpu) => g.memoryType === "unified" || (!g.memTotal && /GB10|Thor|Orin|Jetson/i.test(g.model || g.name || ""));
const liveGpus = (host: Host, now: number) => host.gpus.filter(g => g.class !== "display-only" && g.utilAvailable !== false && fresh(g.sampledAt, now));
// Memory in use: dedicated VRAM summed over the live cards, or, for unified-memory
// machines (DGX Spark, Jetson), the system memory the GPU shares.
function memLoad(host: Host, now: number): { value: number | null; unified: boolean } {
  const live = liveGpus(host, now);
  const unified = host.gpus.length > 0 && host.gpus.every(isUnified);
  if (unified) return { unified, value: fresh(host.systemSampledAt, now) && host.ramTotal ? (host.ramUsed ?? 0) / host.ramTotal * 100 : null };
  const withMem = live.filter(g => g.memTotal && g.memUsed != null);
  const total = withMem.reduce((a, g) => a + (g.memTotal ?? 0), 0);
  return { unified, value: total ? withMem.reduce((a, g) => a + (g.memUsed ?? 0), 0) / total * 100 : null };
}
type Activity = "busy" | "idle" | "nodata";
// One card's GPU activity: computing, idle, or no live GPU sample.
function gpuActivity(g: Gpu, now: number): Activity {
  if (g.class === "display-only" || g.utilAvailable === false || !fresh(g.sampledAt, now) || g.util == null) return "nodata";
  return gpuBusy(g) ? "busy" : "idle";
}
function hostActivity(host: Host, now: number): Activity {
  const acts = host.gpus.filter(g => g.class !== "display-only").map(g => gpuActivity(g, now));
  return (["busy", "idle"] as const).find(a => acts.includes(a)) ?? "nodata";
}
function state(host: Host, language: Language = "zh-TW") {
  const en = language === "en";
  if (host.online === false) return { text: en ? "Offline" : "離線", key: "offline" };
  if (host.online == null) return { text: en ? "Probing" : "探測中", key: "unknown" };
  if (host.telemetryStatus === "collector-error") return { text: en ? "Telemetry issue" : "遙測異常", key: "warning" };
  if (host.telemetryStatus === "driver-mismatch") return { text: en ? "Driver updated, reboot needed" : "驅動已更新，待重開機", key: "warning" };
  if (host.telemetryStatus === "gpu-error") return { text: en ? "GPU unreadable" : "GPU 讀取異常", key: "warning" };
  if (host.telemetryStatus === "healthy") return { text: en ? "Live telemetry" : "即時監控", key: "live" };
  return { text: en ? "Reachable" : "連線正常", key: "reachable" };
}
function gpuName(host: Host, language: Language = "zh-TW") {
  const gpu = gpuModels(host);
  if (!gpu.length) return host.edge ? language === "en" ? "Edge device" : "邊緣裝置" : language === "en" ? "No discrete GPU" : "無獨立 GPU";
  const models = [...new Set(gpu)];
  return `${gpu.length > 1 ? `${gpu.length} × ` : ""}${models.join(" / ")}`;
}

export function GpuFleet() {
  const { language, t } = useLocale();
  const [data, setData] = useState<Fleet | null>(null);
  const [error, setError] = useState(false);
  const [updated, setUpdated] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [params, setParams] = useSearchParams();
  const visible = useRef(true);
  const selectedId = params.get("machine");
  const placeFilter = params.get("place") ?? "";

  useEffect(() => {
    let alive = true;
    let loading = false;
    const load = async () => {
      if (!visible.current || loading) return;
      loading = true;
      try {
        const response = await fetch("/api/gpus", { cache: "no-store", headers: adminHeaders() });
        if (!response.ok) throw new Error(String(response.status));
        const payload = await response.json() as Fleet;
        if (alive) { setData(payload); setError(false); setUpdated(Date.now()); }
      } catch { if (alive) setError(true); }
      finally { loading = false; }
    };
    void load();
    const timer = setInterval(() => void load(), 5_000);
    const clock = setInterval(() => setNow(Date.now()), 1_000);
    const onVisibility = () => { visible.current = document.visibilityState === "visible"; if (visible.current) void load(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => { alive = false; clearInterval(timer); clearInterval(clock); document.removeEventListener("visibilitychange", onVisibility); };
  }, []);

  const hosts = useMemo(() => [...(data?.machines ?? []), ...(data?.inventory?.machines ?? [])], [data]);
  const selected = hosts.find(host => host.id === selectedId) ?? null;
  // Spaces (rooms) taken from each host's place, largest first, for the space chips.
  const places = useMemo(() => {
    const counts = new Map<string, number>();
    for (const host of hosts) { const key = placeOf(host) || "其他"; counts.set(key, (counts.get(key) ?? 0) + 1); }
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-Hant", { numeric: true }));
  }, [hosts]);
  const activePlace = places.some(([key]) => key === placeFilter) ? placeFilter : "";
  const choosePlace = (key: string) => { const next = new URLSearchParams(params); if (key) next.set("place", key); else next.delete("place"); setParams(next, { replace: true }); };
  // Summary cards follow the space filter: capacity from the server's per-place
  // totals, live counts from the cards shown in that space.
  const summary = useMemo(() => {
    if (!data) return null;
    const cap = activePlace ? data.summary.byPlace?.[activePlace] : null;
    if (!activePlace || !cap) return data.summary;
    const inPlace = hosts.filter(host => (placeOf(host) || "其他") === activePlace);
    const live = inPlace.filter(host => host.online).flatMap(host => host.gpus.filter(g => g.class !== "display-only" && fresh(g.sampledAt, now)));
    return { ...data.summary, unifiedMemoryGB: 0, ...cap,
      gpusOnline: live.length, gpusBusy: live.filter(gpuBusy).length,
      hostsUp: inPlace.filter(host => host.online === true).length, hostsTotal: inPlace.length };
  }, [data, hosts, activePlace, now]);
  const filtered = hosts.filter(host => {
    if (activePlace && (placeOf(host) || "其他") !== activePlace) return false;
    const needle = query.trim().toLocaleLowerCase();
    if (needle && !`${host.label} ${placeOf(host)} ${gpuName(host)}`.toLocaleLowerCase().includes(needle)) return false;
    const load = gpuLoad(host, now);
    if (filter === "busy") return load != null && load >= 20 || host.gpus.some(g => g.busy === true && fresh(g.sampledAt, now)) || !host.gpus.length && host.cpuPercent != null && host.cpuPercent >= 20;
    if (filter === "issues") return ["offline", "warning", "unknown"].includes(state(host).key);
    if (filter === "unmonitored") return state(host).key === "reachable";
    return true;
  }).sort((a, b) => {
    // Strongest card first; then physical machines before VMs, more cards before fewer.
    const rank = gpuRank(a) - gpuRank(b);
    if (rank) return rank;
    if (!!a.virtual !== !!b.virtual) return a.virtual ? 1 : -1;
    const count = gpuModels(b).length - gpuModels(a).length;
    if (count) return count;
    if ((a.id === "inv-72") !== (b.id === "inv-72")) return a.id === "inv-72" ? -1 : 1;
    return a.label.localeCompare(b.label, language, { numeric: true });
  });
  const select = (host: Host) => { const next = new URLSearchParams(params); next.set("machine", host.id); setParams(next); };
  const close = () => { const next = new URLSearchParams(params); next.delete("machine"); setParams(next); };

  return <MonitoringChrome eyebrow="HPC Lab · Fleet Monitor" title={language === "en" ? <>Compute <span style={{ color: "var(--brand-light)" }}>Monitor</span></> : <>算力<span style={{ color: "var(--brand-light)" }}>監控</span></>}
    description={t("一眼掌握每台節點；點選節點查看即時遙測、硬體規格與歷史走勢。", "Scan every node at a glance. Select one for live telemetry, hardware specifications and history.")}
    live={!!data && !error && !!updated && now - updated < 20_000}
    meta={<><div>{t("每 5 秒更新遙測", "Telemetry refreshes every 5 seconds")}</div><div>{t("連線狀態每 60 秒探測", "Connectivity checked every 60 seconds")}</div><div>{t("更新", "Updated")} {updated ? dateTime(updated, language) : t("連線中…", "Connecting…")}</div></>}>
    {error && !data && <p role="alert" className="monitor-notice">{t("監控資料暫時無法讀取，系統會自動重試。", "Monitoring data is temporarily unavailable. The system will retry automatically.")}</p>}
    {!data && !error && <div className="panel p-8" role="status">{t("正在載入節點…", "Loading nodes…")}</div>}
    {data && <>
      {error && <p role="alert" className="monitor-notice">{t("連線中斷，目前顯示上次取得的資料。", "Connection lost. Showing the last available data.")}</p>}
      {data.prometheusStatus === "unavailable" && <p role="alert" className="monitor-notice">{t("部分遙測來源暫時無法更新；過期數值會顯示為未知。", "Some telemetry sources are unavailable; stale values appear as unknown.")}</p>}
      {summary && <div className="fleet-summary" aria-label={activePlace ? `${t("算力摘要", "Computing summary")} · ${inventoryText(activePlace, language)}` : t("實驗室算力摘要", "Lab computing summary")}>
        <Summary icon={Cpu} label={t("GPU 算力", "GPU capacity")} value={`${summary.gpusTotal ?? 0} ${t("張", "GPUs")}`} detail={`${summary.gpusOnline ?? 0} ${t("張即時回報", "reporting live")} · ${summary.vramTotalGB ?? 0} GB ${t("顯存", "VRAM")}${summary.unifiedMemoryGB ? ` · ${summary.unifiedMemoryGB} GB ${t("統一記憶體", "unified memory")}` : ""}`} />
        <Summary icon={Server} label={t("實體機器", "Physical machines")} value={`${summary.machinesTracked ?? 0} ${t("台", "machines")}`} detail={`${summary.hostsUp ?? 0}/${summary.hostsTotal ?? 0} ${t("個端點可連線", "endpoints reachable")}`} />
        <Summary icon={Activity} label={t("正在運算", "Computing now")} value={`${summary.gpusBusy ?? 0} ${t("張 GPU", "GPUs")}`} detail={t("使用率達 20%", "At least 20% utilization")} />
        <Summary icon={HardDrive} label={t("系統記憶體", "System memory")} value={`${((summary.ramTotalGB ?? 0) / 1024).toFixed(1)} TB`} detail={`${summary.cpuThreadsTotal ?? 0} ${t("條 CPU 執行緒", "CPU threads")}`} />
      </div>}

      <section className="fleet-overview" aria-labelledby="fleet-heading">
        <div className="fleet-headline"><div><p className="monitor-eyebrow">Node Overview</p><h2 id="fleet-heading">{t("節點總覽", "Node Overview")} <span>{filtered.length} / {hosts.length}</span></h2></div><p>{t("GPU 與 CPU 數值只顯示有效採樣；「連線正常」僅代表端點可連通。", "GPU and CPU values require valid samples. Reachable means only that the endpoint responded.")}</p></div>
        <div className="fleet-controls">
          <label className="fleet-search"><Search size={17} aria-hidden="true" /><span className="sr-only">{t("搜尋節點", "Search nodes")}</span><input value={query} onChange={event => setQuery(event.target.value)} placeholder={t("搜尋機器、位置或 GPU 型號", "Search machine, location or GPU model")} /></label>
          <div className="fleet-filters" role="group" aria-label={t("篩選節點", "Filter nodes")}>
            {([["all", t("全部", "All")], ["busy", t("運算中", "Busy")], ["issues", t("需注意", "Needs attention")], ["unmonitored", t("僅連線探測", "Connectivity only")]] as const).map(([key, label]) => <button key={key} type="button" data-active={filter === key} aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}</button>)}
          </div>
        </div>
        {places.length > 1 && <div className="fleet-places" role="group" aria-label={t("依空間篩選", "Filter by space")}>
          <span className="fleet-places-label"><MapPin size={15} aria-hidden="true" />{t("空間", "Space")}</span>
          {[["", t("全部空間", "All spaces"), hosts.length] as const, ...places.map(([key, count]) => [key, key === "其他" ? t("其他", "Other") : inventoryText(key, language), count] as const)].map(([key, label, count]) =>
            <button key={key || "all"} type="button" data-active={activePlace === key} aria-pressed={activePlace === key} onClick={() => choosePlace(key)}>{label}<span>{count}</span></button>)}
        </div>}
        <ActivityLegend hosts={filtered} now={now} />
        <div className="fleet-cards">
          {filtered.map(host => <NodeRow key={host.id} host={host} now={now} onClick={() => select(host)} />)}
          {!filtered.length && <p className="fleet-empty">{t("沒有符合條件的節點。試著清除搜尋或切換篩選。", "No nodes match. Clear the search or choose another filter.")}</p>}
        </div>
      </section>
      <p className="fleet-source">{t("資料來源：GPU / node exporter、Prometheus、裝置清冊與連線探測。虛擬機直通 GPU 已歸到實體主機，容量不重複計算。", "Sources: GPU and node exporters, Prometheus, equipment inventory and connectivity probes. Passthrough GPUs are counted on their physical hosts only.")}</p>
      {createPortal(<AnimatePresence>{selected && <NodeDetail key={selected.id} host={selected} now={now} onClose={close} />}</AnimatePresence>, document.body)}
    </>}
  </MonitoringChrome>;
}

function Tags({ host }: { host: Host }) {
  const { t } = useLocale();
  const hasGpu = gpuModels(host).length > 0;
  return <span className="fleet-tags">
    <span className="fleet-tag" data-kind={host.virtual ? "vm" : "metal"}>{host.virtual ? "VM" : t("實體機", "Bare metal")}</span>
    <span className="fleet-tag" data-kind={hasGpu ? "gpu" : "nogpu"}>{hasGpu ? host.virtual ? t("GPU 直通", "GPU passthrough") : "GPU" : t("無 GPU", "No GPU")}</span>
  </span>;
}
function Summary({ icon: Icon, label, value, detail }: { icon: typeof Cpu; label: string; value: string; detail: string }) {
  return <div className="fleet-summary-item"><Icon size={18} aria-hidden="true" /><span>{label}</span><strong>{value}</strong><small>{detail}</small></div>;
}
function Meter({ value, label }: { value: number | null; label: string }) {
  return <div className="fleet-meter" aria-label={`${label} ${fmt(value)}`}><span style={{ width: `${Math.max(0, Math.min(100, value ?? 0))}%` }} data-empty={value == null} /></div>;
}
function ActivityLegend({ hosts, now }: { hosts: Host[]; now: number }) {
  const { t } = useLocale();
  const counts = { busy: 0, idle: 0, nodata: 0 };
  for (const h of hosts) for (const g of h.gpus) if (g.class !== "display-only") counts[gpuActivity(g, now)]++;
  const items = [["busy", t("運算中", "Computing")], ["idle", t("閒置", "Idle")], ["nodata", t("無資料", "No data")]] as const;
  return <p className="fleet-legend" aria-label={t("GPU 狀態統計", "GPU activity counts")}>
    {items.map(([k, label]) => <span key={k} data-activity={k}><i />{label}<strong>{counts[k]}</strong></span>)}
    <small>{t("以張計；使用率達 20% 算運算中", "Per GPU; 20% utilization or more counts as computing")}</small>
  </p>;
}
function NodeRow({ host, now, onClick }: { host: Host; now: number; onClick: () => void }) {
  const { language, t } = useLocale();
  const status = state(host, language);
  const load = gpuLoad(host, now);
  const mem = memLoad(host, now);
  const activity = gpuModels(host).length ? hostActivity(host, now) : "nodata";
  const hasGpu = gpuModels(host).length > 0;
  const cpu = fresh(host.systemSampledAt, now) ? host.cpuPercent ?? null : null;
  return <button type="button" className="fleet-card" data-status={status.key} data-activity={hasGpu ? activity : undefined} onClick={onClick} aria-label={`${inventoryText(host.label, language)} · ${status.text}${activity === "busy" ? ` · ${t("運算中", "Computing")}` : ""} · ${t("開啟詳情", "Open details")}`}>
    <FleetIcon kind={fleetKind(gpuModels(host), !!host.virtual)} count={gpuModels(host).length} load={status.key === "offline" ? null : load} seed={host.id} />
    <span className="fleet-card-top"><span className="fleet-card-name"><strong>{inventoryText(host.label, language)}</strong></span><ArrowUpRight size={15} aria-hidden="true" /></span>
    <span className="fleet-card-location">{inventoryText(placeOf(host), language) || t("實驗室", "Lab")}</span>
    <Tags host={host} />
    <span className="fleet-card-model">{gpuName(host, language)}</span>
    <span className="fleet-card-bottom"><span className="fleet-status" data-status={status.key}><i />{status.text}</span><span className="fleet-card-meters">
      {hasGpu && <>
        <span className="fleet-card-load">GPU <strong>{fmt(load)}</strong><Meter value={load} label={t("GPU 使用率", "GPU utilization")} /></span>
        <span className="fleet-card-load" data-kind="mem">{mem.unified ? t("記憶體", "Memory") : t("顯存", "VRAM")} <strong>{fmt(mem.value)}</strong><Meter value={mem.value} label={mem.unified ? t("統一記憶體用量", "Unified memory used") : t("顯存用量", "VRAM used")} /></span>
      </>}
      <span className="fleet-card-load" data-kind="cpu">CPU <strong>{fmt(cpu)}</strong><Meter value={cpu} label={t("CPU 使用率", "CPU utilization")} /></span>
    </span></span>
  </button>;
}

function NodeDetail({ host, now, onClose }: { host: Host; now: number; onClose: () => void }) {
  const { language, t } = useLocale();
  const [tab, setTab] = useState<"live" | "history">("live");
  const [hours, setHours] = useState(24);
  const [history, setHistory] = useState<History | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { onCloseRef.current(); return; }
      if (event.key !== "Tab") return;
      const controls = [...(panelRef.current?.querySelectorAll<HTMLElement>('button, a[href], [tabindex]:not([tabindex="-1"])') ?? [])].filter(element => !element.hasAttribute("disabled"));
      if (!controls.length) return;
      if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls[controls.length - 1].focus(); }
      else if (!event.shiftKey && document.activeElement === controls[controls.length - 1]) { event.preventDefault(); controls[0].focus(); }
    };
    window.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = previous; previousFocus?.focus(); };
  }, []);
  useEffect(() => {
    if (tab !== "history") return;
    let alive = true;
    setHistory(null);
    fetch(`/api/monitoring/history/${encodeURIComponent(host.id)}?hours=${hours}`, { cache: "no-store" })
      .then(response => { if (!response.ok) throw new Error(String(response.status)); return response.json(); })
      .then((result: History) => { if (alive) { setHistory(result); setHistoryError(false); } })
      .catch(() => { if (alive) setHistoryError(true); });
    return () => { alive = false; };
  }, [tab, hours, host.id]);
  const status = state(host, language);
  const cpu = fresh(host.systemSampledAt, now) ? host.cpuPercent ?? null : null;
  const ram = fresh(host.systemSampledAt, now) && host.ramUsed != null && host.ramTotal ? host.ramUsed / host.ramTotal * 100 : null;
  const computeGpus = host.gpus.filter(g => g.class !== "display-only");
  return <motion.div className="fleet-detail-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <motion.aside ref={panelRef} role="dialog" aria-modal="true" aria-label={`${inventoryText(host.label, language)} ${t("節點詳情", "node details")}`} className="fleet-detail" initial={{ x: "100%" }} animate={{ x: 0 }} exit={{ x: "100%" }} transition={{ type: "spring", damping: 32, stiffness: 300 }}>
      <header className="fleet-detail-header"><div><p className="monitor-eyebrow">Node Detail · {host.id}</p><h2>{inventoryText(host.label, language)}</h2><Tags host={host} /><p>{inventoryText(placeOf(host), language) || t("實驗室", "Lab")} {host.virtual ? t("· 虛擬機，容量已計入實體主機", "· Virtual machine; capacity counted on physical host") : ""}</p></div><button ref={closeRef} type="button" className="fleet-close" onClick={onClose} aria-label={t("關閉詳情", "Close details")}><X size={20} /></button></header>
      <div className="fleet-detail-status"><span className="fleet-status" data-status={status.key}><i />{status.text}</span><span>{host.online === false ? `${t("最後回應", "Last response")} ${dateTime(host.lastSeen, language)}` : host.latencyMs != null ? `${t("連線延遲", "Latency")} ${host.latencyMs} ms` : ""}</span></div>
      <div className="fleet-detail-tabs" role="tablist" aria-label={t("節點資料", "Node data")}><button role="tab" aria-selected={tab === "live"} onClick={() => setTab("live")}>{t("目前狀態", "Current status")}</button><button role="tab" aria-selected={tab === "history"} onClick={() => setTab("history")}>{t("歷史走勢", "History")}</button></div>
      {tab === "live" ? <div className="fleet-detail-body">
        <div className="fleet-detail-metrics"><Metric label={t("GPU 平均使用率", "Average GPU utilization")} value={fmt(gpuLoad(host, now))} note={computeGpus.some(g => g.migEnabled) ? t("MIG 卡不提供整卡使用率", "MIG GPUs do not report whole-card utilization") : t("最新有效採樣", "Latest valid sample")} /><Metric label={t("CPU 使用率", "CPU utilization")} value={fmt(cpu)} note={host.systemSampledAt ? `${t("採樣", "Sampled")} ${dateTime(host.systemSampledAt, language)}` : t("尚未接入遙測", "Telemetry not connected")} /><Metric label={t("記憶體使用率", "Memory utilization")} value={fmt(ram)} note={host.ramTotal ? `${host.ramUsed && ram != null ? (host.ramUsed / GB).toFixed(1) : "—"} / ${(host.ramTotal / GB).toFixed(0)} GB` : host.ramGB ? `${t("容量", "Capacity")} ${host.ramGB} GB` : t("尚無資料", "No data")} /></div>
        <h3>{t("GPU 配置與運行", "GPU Configuration & Activity")}</h3>
        {computeGpus.length ? computeGpus.map((gpu, index) => {
          const valid = fresh(gpu.sampledAt, now);
          const util = valid && gpu.utilAvailable !== false && gpu.util != null ? gpu.util * 100 : null;
          return <div className="fleet-gpu-detail" key={`${gpu.index ?? index}-${gpu.model}`}><div className="fleet-gpu-title"><strong>{gpu.model || gpu.name}</strong><span>{gpu.migEnabled ? `MIG · ${gpu.migProfile || t("已啟用", "Enabled")}` : valid ? `${t("即時採樣", "Live sample")}${gpu.busy != null ? ` · ${gpu.busy ? t("運算中", "Computing") : t("閒置", "Idle")}` : ""}` : t("未接入／採樣已過期", "Not connected / sample expired")}</span></div><div className="fleet-gpu-load"><span>{t("使用率", "Utilization")} {gpu.migEnabled ? t("MIG 不提供整卡數值", "Whole-card value unavailable for MIG") : fmt(util)}</span><Meter value={util} label={t("GPU 使用率", "GPU utilization")} /></div><dl><div><dt>{gpu.memoryType === "unified" ? t("記憶體", "Memory") : t("顯存", "VRAM")}</dt><dd>{gpu.memoryType === "unified" ? `${gpu.unifiedMemoryGB ?? "—"} GB ${t("統一記憶體（與系統共用）", "unified (shared with system)")}` : valid && gpu.memUsed != null ? `${(gpu.memUsed / GB).toFixed(1)} / ` : "— / "}{gpu.memoryType === "unified" ? "" : gpu.memTotal ? `${(gpu.memTotal / GB).toFixed(0)} GB` : gpu.vramGB ? `${gpu.vramGB} GB` : "—"}</dd></div><div><dt>{t("溫度", "Temperature")}</dt><dd>{valid && gpu.temp != null ? `${gpu.temp} °C` : "—"}</dd></div><div><dt>{t("功耗", "Power")}</dt><dd>{valid && gpu.power != null ? `${gpu.power.toFixed(1)} W` : "—"}</dd></div><div><dt>{t("採樣", "Sampled")}</dt><dd>{dateTime(gpu.sampledAt, language)}</dd></div></dl></div>;
        }) : <p className="fleet-detail-note">{t("此節點沒有可計入算力的獨立 GPU。", "This node has no discrete GPU counted toward compute capacity.")}</p>}
        <h3>{t("硬體與位置", "Hardware & Location")}</h3><dl className="fleet-specs">{[[t("位置", "Location"), placeOf(host)], [t("類型", "Type"), host.type], [t("處理器", "Processor"), host.cpu], [t("CPU 執行緒", "CPU threads"), host.cpuThreads], [t("記憶體", "Memory"), host.ramGB ? `${host.ramGB} GB` : null], [t("系統", "System"), host.os]].filter((row) => row[1] != null && row[1] !== "").map(([key, value]) => <div key={String(key)}><dt>{key}</dt><dd>{typeof value === "string" ? inventoryText(value, language) : value}</dd></div>)}</dl>
        {status.key === "reachable" && <p className="fleet-detail-note">{t("此機器目前只確認連線，使用率與溫度尚無有效 exporter 採樣。", "This machine is reachable, but utilization and temperature have no valid exporter samples yet.")}</p>}
        {status.key === "offline" && <p className="fleet-detail-note">{t("連線探測未回應；最後回應時間：", "Connectivity probe did not respond; last response: ")}{dateTime(host.lastSeen, language)}{t("。", ".")}</p>}
      </div> : <div className="fleet-detail-body"><div className="fleet-range" role="group" aria-label={t("歷史時間範圍", "History range")}>{([[1, t("1 小時", "1 hour")], [6, t("6 小時", "6 hours")], [24, t("24 小時", "24 hours")], [168, t("7 天", "7 days")], [720, t("30 天", "30 days")]] as const).map(([value, label]) => <button key={value} data-active={hours === value} onClick={() => setHours(Number(value))}>{label}</button>)}</div>
        {historyError ? <p className="fleet-detail-note" role="alert">{t("歷史服務暫時無法讀取，請稍後再試。", "History is temporarily unavailable. Please try again later.")}</p> : !history ? <p className="fleet-detail-note">{t("正在讀取歷史紀錄…", "Loading history…")}</p> : !history.points.length ? <p className="fleet-detail-note">{t("這段時間尚未累積採樣。歷史紀錄從服務啟用後開始保存，不回填舊數值。", "No samples in this period. History begins when the service starts and is not backfilled.")}</p> : <><p className="fleet-detail-note">{t(`實際採樣 ${history.points.length} 筆 · 最早 ${dateTime(history.startedAt)} · 每分鐘保存一次，保留 30 天。`, `${history.points.length} samples · earliest ${dateTime(history.startedAt, language)} · saved every minute for 30 days.`)}</p><HistoryChart points={history.points} field="gpuUtil" label={t("GPU 平均使用率", "Average GPU utilization")} /><HistoryChart points={history.points} field="cpuPercent" label={t("CPU 使用率", "CPU utilization")} /><HistoryChart points={history.points} field="ramPercent" label={t("記憶體使用率", "Memory utilization")} /></>}
      </div>}
    </motion.aside>
  </motion.div>;
}
function Metric({ label, value, note }: { label: string; value: string; note: string }) { return <div className="fleet-metric"><span>{label}</span><strong>{value}</strong><small>{note}</small></div>; }
function HistoryChart({ points, field, label }: { points: Sample[]; field: "gpuUtil" | "cpuPercent" | "ramPercent"; label: string }) {
  const { language, t } = useLocale();
  const valid = points.filter(point => point[field] != null);
  if (!valid.length) return <div className="fleet-chart"><div><strong>{label}</strong><span>{t("沒有有效採樣", "No valid samples")}</span></div></div>;
  const min = points[0].at;
  const span = Math.max(1, points[points.length - 1].at - min);
  // Break the line where telemetry is missing or the collector skipped an interval.
  const segments: Sample[][] = [];
  points.forEach((point, index) => {
    if (point[field] == null) return;
    if (!index || points[index - 1][field] == null || point.at - points[index - 1].at > 120_000) segments.push([]);
    segments[segments.length - 1].push(point);
  });
  const x = (at: number) => 8 + (at - min) / span * 584;
  const y = (value: number) => 100 - Math.max(0, Math.min(100, value)) * .8;
  return <div className="fleet-chart"><div><strong>{label}</strong><span>{t("目前", "Now")} {fmt(valid[valid.length - 1][field])}</span></div><svg viewBox="0 0 600 112" role="img" aria-label={`${label} ${t("歷史趨勢", "history trend")}`} preserveAspectRatio="none"><path d="M 8 20 H 592 M 8 60 H 592 M 8 100 H 592" stroke="currentColor" opacity=".12" strokeWidth="1" fill="none" />{segments.map((segment, index) => <polyline key={index} points={segment.map(point => `${x(point.at)},${y(point[field] as number)}`).join(" ")} fill="none" stroke="var(--brand-light)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />)}</svg><small>{dateTime(points[0].at, language)} — {dateTime(points[points.length - 1].at, language)}</small></div>;
}
