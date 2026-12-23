import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, Ban, BookOpen, Check, Copy, Eye, EyeOff, KeyRound, LogOut, Pencil, Plus, Server, Ticket, Trash2, Users } from "lucide-react";
import { useLocale } from "../../lib/locale";
import { adminHeaders, rememberAdmin } from "../../lib/adminSession";
import "./nodes.css";

// Management of self-registered GPU hosts (node-registry.ts), in two modes:
//   admin       /admin/nodes  admin password, every host, contributor keys
//   contributor /nodes        contributor key, only that person's own hosts;
//                             their hosts go public as soon as they report.
type Mode = "admin" | "contributor";
type Gpu = { index: string; model: string; util: number | null; memUsed: number | null; memTotal: number | null; temp: number | null };
type AgentNode = {
  id: string; name: string; place: string; status: "pending" | "approved" | "hidden" | "revoked";
  enrolledAt: string; approvedAt: string | null; lastSeen: string | null; hostname: string | null;
  os?: string | null; agentVersion: string | null; driver: string | null; contributorId: number | null;
  online: boolean; telemetryStatus: string; gpuStatus: string | null; gpuMessage: string | null;
  cpuPercent: number | null; ramUsed: number | null; ramTotal: number | null; gpus: Gpu[];
};
type Code = { id: number; label: string; createdAt: string; expiresAt: string; usesLeft: number; active: boolean; autoApprove: boolean; owner: string | null };
type Contributor = { id: number; name: string; createdAt: string; active: boolean; nodes: number };
type Dialog =
  | { kind: "code" } | { kind: "code-made"; code: string; expiresAt: string; usesLeft: number; autoApprove: boolean }
  | { kind: "edit"; node: AgentNode } | { kind: "key" } | { kind: "key-made"; name: string; key: string }
  | { kind: "confirm"; title: string; body: string; action: string; run: () => Promise<unknown> };

const GB = 1024 ** 3;
const CONTRIBUTOR_KEY = "hpclab-contributor";
const storedContributor = (): Record<string, string> => {
  try { const k = sessionStorage.getItem(CONTRIBUTOR_KEY); return k ? { "X-Contributor-Key": k } : {}; } catch { return {}; }
};

export function NodeAdminPage() { return <NodeManager mode="admin" />; }
export function NodeContributorPage() { return <NodeManager mode="contributor" />; }

function CopyBox({ text }: { text: string }) {
  const { t } = useLocale();
  const [done, setDone] = useState(false);
  return <div className="nu-code"><pre>{text}</pre>
    <button type="button" className="nu-icon" aria-label={t("複製", "Copy")} title={t("複製", "Copy")}
      onClick={() => navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }).catch(() => undefined)}>
      {done ? <Check size={16} /> : <Copy size={16} />}
    </button></div>;
}

function Modal({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose]);
  return <div className="nu-modal" onMouseDown={e => e.target === e.currentTarget && onClose()}>
    <div className="nu-dialog" role="dialog" aria-modal="true">{children}</div>
  </div>;
}

function NodeManager({ mode }: { mode: Mode }) {
  const { t, language } = useLocale();
  const admin = mode === "admin";
  const base = admin ? "/api/admin" : "/api/contributor";
  const [headers, setHeaders] = useState<Record<string, string>>(admin ? adminHeaders() : storedContributor());
  const [secret, setSecret] = useState("");
  const [nodes, setNodes] = useState<AgentNode[] | null>(null);
  const [codes, setCodes] = useState<Code[]>([]);
  const [contributors, setContributors] = useState<Contributor[]>([]);
  const [me, setMe] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [form, setForm] = useState({ label: "", days: "7", never: false, uses: "5", anyUses: false, auto: false, name: "", place: "", keyName: "" });
  const authed = Object.keys(headers).length > 0;
  const date = (v: string | null) => v ? new Date(v).toLocaleString(language === "en" ? "en-US" : "zh-TW", { timeZone: "Asia/Taipei", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";
  const unlimited = (v: string | null) => !!v && v.startsWith("9999");
  const day = (v: string) => unlimited(v) ? t("不限", "Never") : new Date(v).toLocaleDateString(language === "en" ? "en-US" : "zh-TW", { timeZone: "Asia/Taipei" });
  const ownerName = (id: number | null) => id == null ? t("管理者", "Admin") : contributors.find(c => c.id === id)?.name ?? `#${id}`;
  const close = useCallback(() => setDialog(null), []);

  const load = useCallback(async () => {
    if (!authed) return;
    try {
      const r = await fetch(`${base}/agent-nodes`, { headers, cache: "no-store" });
      if (r.status === 401) {
        setHeaders({}); setError(admin ? t("密碼錯誤或已過期", "Wrong or expired password") : t("金鑰錯誤或已停用", "Key invalid or disabled"));
        if (!admin) try { sessionStorage.removeItem(CONTRIBUTOR_KEY); } catch { /* ignore */ }
        return;
      }
      if (!r.ok) throw new Error(String(r.status));
      const data = await r.json();
      setNodes(data.nodes); setCodes(data.codes); setContributors(data.contributors ?? []); setMe(data.me ?? null); setError(null);
    } catch { setError(t("讀取失敗，稍後自動重試", "Could not load; retrying")); }
  }, [authed, headers, base, admin, t]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [load]);

  const call = async (method: string, url: string, body?: unknown) => {
    const r = await fetch(url, { method, headers: { ...headers, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) { setError(r.status === 429 ? t("有效的註冊碼太多，請先停用舊的", "Too many active codes; disable old ones first") : t("操作失敗，請再試一次", "Action failed; try again")); return null; }
    await load();
    return r.json();
  };

  const signIn = () => {
    const value = secret.trim();
    if (admin) { rememberAdmin(value); setHeaders({ "X-Admin-Password": value }); }
    else { try { sessionStorage.setItem(CONTRIBUTOR_KEY, value); } catch { /* ignore */ } setHeaders({ "X-Contributor-Key": value }); }
    setError(null);
  };
  const signOut = () => { if (!admin) try { sessionStorage.removeItem(CONTRIBUTOR_KEY); } catch { /* ignore */ } setHeaders({}); setNodes(null); };
  const title = admin ? t("GPU 節點管理", "GPU node admin") : t("我的 GPU 節點", "My GPU nodes");

  if (!authed) return <main className="nodes-ui"><div className="nu-signin">
    <h1>{title}</h1>
    <p className="nu-note">{admin ? t("輸入官網管理密碼。", "Enter the site admin password.")
      : t("輸入管理者私下給你的協作者金鑰（hpc_ 開頭）。你只會看到、也只能管理自己安裝的主機。", "Enter the contributor key (starts with hpc_) you were given. You see and manage only the hosts you installed.")}</p>
    {error && <p className="nu-alert bad">{error}</p>}
    <label className="nu-field">{admin ? t("管理密碼", "Admin password") : t("協作者金鑰", "Contributor key")}
      <input id="node-secret" type="password" autoComplete="off" value={secret} onChange={e => setSecret(e.target.value)} onKeyDown={e => e.key === "Enter" && secret && signIn()} /></label>
    <button type="button" className="nu-btn pri" disabled={!secret} onClick={signIn}>{t("登入", "Sign in")}</button>
    {!admin && <Link className="nu-btn" to="/nodes/guide"><BookOpen size={16} />{t("先看設定教學", "Read the setup guide")}</Link>}
  </div></main>;

  const state = (n: AgentNode): [string, "good" | "warn" | "bad" | ""] => {
    if (n.status === "revoked") return [t("已撤銷", "Revoked"), "bad"];
    if (n.status === "pending") return [t("等待核准", "Pending"), "warn"];
    if (n.status === "hidden") return [t("已隱藏", "Hidden"), ""];
    if (!n.online) return [t("離線", "Offline"), "bad"];
    if (n.telemetryStatus === "driver-mismatch") return [t("驅動待重開機", "Reboot needed"), "warn"];
    if (n.telemetryStatus === "gpu-error") return [t("GPU 讀取異常", "GPU unreadable"), "warn"];
    return [t("連線中", "Online"), "good"];
  };
  const gpuText = (n: AgentNode) => {
    if (!n.gpus.length) return t("沒有 GPU", "No GPU");
    const models = [...new Set(n.gpus.map(g => g.model.replace(/^NVIDIA\s+(GeForce\s+)?/i, "")))];
    return `${n.gpus.length > 1 ? `${n.gpus.length} × ` : ""}${models.join(" / ")}`;
  };
  const gpuLoad = (n: AgentNode) => {
    const live = n.gpus.filter(g => g.util != null);
    if (!live.length) return null;
    const used = n.gpus.reduce((s, g) => s + (g.memUsed ?? 0), 0), total = n.gpus.reduce((s, g) => s + (g.memTotal ?? 0), 0);
    return `${t("使用率", "Util")} ${Math.round(live.reduce((s, g) => s + (g.util ?? 0), 0) / live.length * 100)}% · ${t("顯存", "VRAM")} ${(used / GB).toFixed(1)}/${(total / GB).toFixed(0)} GB`;
  };
  const installLine = (code: string) => `curl -fsSL ${location.origin}/agent/install.sh | sudo sh -s -- --code ${code} --name "主機名稱" --place "位置"`;
  const windowsLine = (code: string) => `[Net.ServicePointManager]::SecurityProtocol='Tls12'; & ([scriptblock]::Create((irm ${location.origin}/agent/install.ps1))) -Code ${code} -Name "主機名稱" -Place "位置"`;
  const pending = (nodes ?? []).filter(n => n.status === "pending");
  const openCode = () => { setForm(f => ({ ...f, label: "", days: "7", never: false, uses: "5", anyUses: false, auto: false })); setDialog({ kind: "code" }); };
  const confirm = (title: string, body: string, action: string, run: () => Promise<unknown>) => setDialog({ kind: "confirm", title, body, action, run });

  return <main className="nodes-ui">
    <header className="nu-band"><div className="nu-wrap">
      {admin ? <Link className="nu-crumb" to="/admin"><ArrowLeft size={16} />{t("管理控制台", "Admin dashboard")}</Link>
        : <p className="nu-crumb">{t("登入身分：", "Signed in as ")}<strong style={{ color: "var(--text)" }}>{me}</strong>
          <button type="button" className="nu-icon" style={{ width: 36, height: 32 }} onClick={signOut} aria-label={t("登出", "Sign out")} title={t("登出", "Sign out")}><LogOut size={15} /></button></p>}
      <div className="nu-band-row">
        <div>
          <h1><Server size={30} aria-hidden="true" />{title}</h1>
          <p>{admin
            ? t("管理所有自行註冊的 GPU 主機、註冊碼與協作者。協作者的主機回報後直接公開；公開頁面只顯示 GPU 編號與位置。", "Manage every self-registered GPU host, enrolment code and contributor. Contributor hosts go public once they report; the public page shows only a GPU number and location.")
            : t("新增、修改、隱藏或刪除你安裝的 GPU 主機。主機回報後就會出現在 GPU 監控頁，公開頁面只顯示 GPU 編號與位置。", "Add, edit, hide or delete the GPU hosts you installed. They appear on the GPU monitor once they report; the public page shows only a GPU number and location.")}</p>
        </div>
        <div className="nu-actions">
          <Link className="nu-btn" to="/nodes/guide"><BookOpen size={16} />{t("設定教學", "Setup guide")}</Link>
          <button type="button" className="nu-btn pri" onClick={openCode}><Plus size={16} />{t("新增節點", "Add a node")}</button>
        </div>
      </div>
    </div></header>

    <div className="nu-wrap nu-main">
      {error && <p className="nu-alert bad">{error}</p>}
      {admin && pending.length > 0 && <p className="nu-alert">{t(`有 ${pending.length} 台主機等待核准，按該列的 ✓ 即可公開。`, `${pending.length} host(s) waiting; press ✓ on the row to publish.`)}</p>}

      <section className="nu-card">
        <div className="nu-card-head"><h2><Server size={18} />{t("目前的節點", "Your nodes")}</h2>
          <button type="button" className="nu-btn" onClick={openCode}><Plus size={16} />{t("新增", "Add")}</button></div>
        {nodes === null ? <p className="nu-empty">{t("讀取中…", "Loading…")}</p>
          : nodes.length === 0 ? <div className="nu-empty">
            <p>{t("還沒有節點。按「新增節點」產生安裝指令，到主機上執行一行就會出現在這裡。", "No nodes yet. Press “Add a node” for an install command; run it on a host and it appears here.")}</p>
            <Link className="nu-btn" to="/nodes/guide"><BookOpen size={16} />{t("看步驟教學", "See the steps")}</Link></div>
          : <div className="nu-scroll"><table className="nu-table">
            <thead><tr><th>{t("名稱", "Name")}</th><th>GPU</th><th>{t("狀態", "Status")}</th><th>{t("最後回報", "Last report")}</th>{admin && <th>{t("安裝者", "Installer")}</th>}<th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
            <tbody>{nodes.map(n => {
              const [label, tone] = state(n);
              const usage = gpuLoad(n);
              return <tr key={n.id} className={n.status === "hidden" || n.status === "revoked" ? "dim" : ""}>
                <td><span className="nu-name"><span className={`nu-dot ${tone}`} aria-hidden="true" /><span>{n.name}<span className="nu-sub">{n.place || t("未設定位置", "No location")} · {n.hostname ?? "—"}</span></span></span></td>
                <td>{gpuText(n)}<span className="nu-sub">{usage ?? (n.gpuMessage ? n.gpuMessage.slice(0, 60) : n.driver ? `${t("驅動", "Driver")} ${n.driver}` : "—")}</span></td>
                <td><span className={`nu-pill ${tone}`}>{label}</span></td>
                <td className="num" data-label={t("最後回報", "Last seen")}>{date(n.lastSeen)}</td>
                {admin && <td data-label={t("安裝者", "Installer")}>{ownerName(n.contributorId)}</td>}
                <td><div className="nu-ops">
                  {admin && n.status === "pending" && <button type="button" className="nu-icon ok" title={t("核准並公開", "Approve")} aria-label={t("核准並公開", "Approve")} onClick={() => void call("PATCH", `${base}/agent-nodes/${n.id}`, { status: "approved" })}><Check size={16} /></button>}
                  {(n.status === "approved" || n.status === "hidden") && <button type="button" className="nu-icon" title={n.status === "hidden" ? t("重新公開", "Show") : t("暫時隱藏", "Hide")} aria-label={n.status === "hidden" ? t("重新公開", "Show") : t("暫時隱藏", "Hide")}
                    onClick={() => void call("PATCH", `${base}/agent-nodes/${n.id}`, { status: n.status === "hidden" ? "approved" : "hidden" })}>{n.status === "hidden" ? <EyeOff size={16} /> : <Eye size={16} />}</button>}
                  {n.status !== "revoked" && <button type="button" className="nu-icon" title={t("修改名稱與位置", "Edit")} aria-label={t("修改名稱與位置", "Edit")} onClick={() => { setForm(f => ({ ...f, name: n.name, place: n.place })); setDialog({ kind: "edit", node: n }); }}><Pencil size={16} /></button>}
                  <button type="button" className="nu-icon danger" title={t("刪除", "Delete")} aria-label={t("刪除", "Delete")}
                    onClick={() => confirm(t(`刪除「${n.name}」？`, `Delete “${n.name}”?`), t("網站上的紀錄會立刻刪除，這台主機的 token 也會失效。主機上的程式請另外執行 --uninstall 移除；要再接上就重新安裝。", "The record is removed and its token stops working. Remove the agent on the host with --uninstall; reinstall to add it back."), t("刪除", "Delete"), () => call("DELETE", `${base}/agent-nodes/${n.id}`))}><Trash2 size={16} /></button>
                </div></td>
              </tr>;
            })}</tbody></table></div>}
      </section>

      <section className="nu-card">
        <div className="nu-card-head"><h2><Ticket size={18} />{t("註冊碼", "Enrolment codes")}</h2>
          <button type="button" className="nu-btn" onClick={openCode}><Plus size={16} />{t("產生", "Create")}</button></div>
        <div className="nu-card-body" style={{ paddingBottom: codes.length ? 0 : undefined }}><p className="nu-note">{t("註冊碼是主機安裝時用的憑證，可以裝幾台由你決定，過期或用完就失效。安裝指令只在產生時顯示一次。", "An enrolment code lets hosts install. You choose how many; it stops working when it expires or runs out. The install command is shown only once.")}</p></div>
        {codes.length > 0 && <div className="nu-scroll"><table className="nu-table">
          <thead><tr><th>{t("用途", "Label")}</th><th>{t("到期日", "Expires")}</th><th>{t("剩餘台數", "Uses left")}</th>{admin && <th>{t("核准", "Approval")}</th>}<th>{t("建立時間", "Created")}</th><th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
          <tbody>{codes.map(c => <tr key={c.id} className={c.active ? "" : "dim"}>
            <td><span className="nu-name"><span className={`nu-dot ${c.active ? "good" : "bad"}`} aria-hidden="true" /><span>{c.label}{admin && c.owner && <span className="nu-sub">{c.owner}</span>}</span></span></td>
            <td className={`num ${c.active ? "" : "nu-expired"}`} data-label={t("到期日", "Expires")}>{day(c.expiresAt)}</td>
            <td className="num" data-label={t("剩餘台數", "Uses left")}>{c.usesLeft < 0 ? t("不限", "No limit") : c.usesLeft}</td>
            {admin && <td data-label={t("核准", "Approval")}>{c.autoApprove ? t("自動公開", "Automatic") : t("需核准", "Manual")}</td>}
            <td className="num" data-label={t("建立時間", "Created")}>{date(c.createdAt)}</td>
            <td><div className="nu-ops">{c.active && <button type="button" className="nu-icon danger" title={t("停用", "Disable")} aria-label={t("停用", "Disable")}
              onClick={() => confirm(t(`停用註冊碼「${c.label}」？`, `Disable “${c.label}”?`), t("已經裝好的主機不受影響，只是之後不能再用它安裝。", "Installed hosts are unaffected; the code just can't enrol new ones."), t("停用", "Disable"), () => call("DELETE", `${base}/agent-codes/${c.id}`))}><Ban size={16} /></button>}</div></td>
          </tr>)}</tbody></table></div>}
      </section>

      {admin && <section className="nu-card">
        <div className="nu-card-head"><h2><Users size={18} />{t("協作者金鑰", "Contributor keys")}</h2>
          <button type="button" className="nu-btn" onClick={() => { setForm(f => ({ ...f, keyName: "" })); setDialog({ kind: "key" }); }}><KeyRound size={16} />{t("產生金鑰", "Create key")}</button></div>
        <div className="nu-card-body" style={{ paddingBottom: contributors.length ? 0 : undefined }}><p className="nu-note">{t(`協作者用金鑰登入 ${location.origin}/nodes，只能管理自己裝的主機，看不到別人的主機、留言或成員資料；他的主機回報後直接公開。停用金鑰時他的註冊碼一起失效，已裝的主機繼續回報。`, `Contributors sign in at ${location.origin}/nodes and manage only their own hosts, which go public once they report. Disabling a key also disables that person's codes; installed hosts keep reporting.`)}</p></div>
        {contributors.length > 0 && <div className="nu-scroll"><table className="nu-table">
          <thead><tr><th>{t("名稱", "Name")}</th><th>{t("主機數", "Hosts")}</th><th>{t("狀態", "Status")}</th><th>{t("建立時間", "Created")}</th><th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
          <tbody>{contributors.map(c => <tr key={c.id} className={c.active ? "" : "dim"}>
            <td><span className="nu-name"><span className={`nu-dot ${c.active ? "good" : "bad"}`} aria-hidden="true" />{c.name}</span></td>
            <td className="num" data-label={t("主機數", "Hosts")}>{c.nodes}</td>
            <td><span className={`nu-pill ${c.active ? "good" : "bad"}`}>{c.active ? t("有效", "Active") : t("已停用", "Disabled")}</span></td>
            <td className="num" data-label={t("建立時間", "Created")}>{date(c.createdAt)}</td>
            <td><div className="nu-ops">{c.active && <button type="button" className="nu-icon danger" title={t("停用", "Disable")} aria-label={t("停用", "Disable")}
              onClick={() => confirm(t(`停用「${c.name}」的金鑰？`, `Disable ${c.name}'s key?`), t("他將無法登入，未用完的註冊碼一起失效。已安裝的主機繼續回報，可在上方節點列表隱藏或刪除。", "They can no longer sign in and their unused codes stop working. Installed hosts keep reporting; hide or delete them above."), t("停用", "Disable"), () => call("DELETE", `/api/admin/agent-contributors/${c.id}`))}><Ban size={16} /></button>}</div></td>
          </tr>)}</tbody></table></div>}
      </section>}
    </div>

    {dialog?.kind === "code" && <Modal onClose={close}>
      <h2>{t("新增節點：產生註冊碼", "Add a node: create a code")}</h2>
      <p className="nu-note">{t("產生後會給你一行安裝指令，在每台要接上的主機執行即可。顯示卡會自動偵測，不用填。", "You'll get one install command to run on each host. GPUs are detected automatically.")}</p>
      <div className="nu-form">
        <label className="nu-field">{t("用途（自己看得懂就好）", "Label")}<input type="text" value={form.label} maxLength={60} placeholder={t("例如 教安組", "e.g. office")} onChange={e => setForm({ ...form, label: e.target.value })} /></label>
        <div className="nu-row">
          <label className="nu-field">{t("有效天數（1–30）", "Valid days (1–30)")}<input type="number" min={1} max={30} value={form.never ? "" : form.days} placeholder={form.never ? t("不限", "Never") : ""} disabled={form.never} onChange={e => setForm({ ...form, days: e.target.value })} /></label>
          <label className="nu-field">{t("可以裝幾台", "Number of hosts")}<input type="number" min={1} max={admin ? 50 : 20} value={form.anyUses ? "" : form.uses} placeholder={form.anyUses ? t("不限", "No limit") : ""} disabled={form.anyUses} onChange={e => setForm({ ...form, uses: e.target.value })} /></label>
        </div>
        <label className="nu-check"><input type="checkbox" checked={form.never} onChange={e => setForm({ ...form, never: e.target.checked })} />{t("不限天數（不會過期，裝滿台數或手動停用才失效）", "Never expires (ends when used up or disabled)")}</label>
        <label className="nu-check"><input type="checkbox" checked={form.anyUses} onChange={e => setForm({ ...form, anyUses: e.target.checked })} />{t("不限台數（同一組碼可以一直裝，適合放進安裝腳本；不用時記得停用）", "No host limit (one code for any number of installs, e.g. in a setup script; disable it when done)")}</label>
        {admin && <label className="nu-check"><input type="checkbox" checked={form.auto} onChange={e => setForm({ ...form, auto: e.target.checked })} />{t("裝好就直接公開（不勾則要你核准）", "Publish automatically (otherwise needs approval)")}</label>}
      </div>
      <div className="nu-dialog-foot">
        <button type="button" className="nu-btn" onClick={close}>{t("取消", "Cancel")}</button>
        <button type="button" className="nu-btn pri" onClick={async () => {
          const r = await call("POST", `${base}/agent-codes`, { label: form.label, days: form.never ? 0 : Number(form.days), uses: form.anyUses ? 0 : Number(form.uses), autoApprove: form.auto });
          if (r) setDialog({ kind: "code-made", ...r }); else close();
        }}>{t("產生", "Create")}</button>
      </div>
    </Modal>}

    {dialog?.kind === "code-made" && <Modal onClose={close}>
      <h2>{t("複製這行安裝指令", "Copy this install command")}</h2>
      <p className="nu-alert">{t("這行指令只會顯示這一次，關掉就看不到了。只私下傳給要安裝的人，不要貼到群組。", "This is shown only once. Share it privately with whoever installs; never post it in a group chat.")}</p>
      <p className="nu-os">Linux <span>{t("用有 sudo 的帳號執行", "run with sudo")}</span></p>
      <CopyBox text={installLine(dialog.code)} />
      <p className="nu-os">Windows <span>{t("在「以系統管理員身分執行」的 PowerShell 貼上", "paste into PowerShell opened with Run as administrator")}</span></p>
      <CopyBox text={windowsLine(dialog.code)} />
      <p className="nu-note">{t("依主機的系統選一行，把「主機名稱」換成你認得的名字（只有管理頁看得到），「位置」換成公開顯示的地點。同一個註冊碼兩種系統都能用。", "Pick the line for the host's OS. Replace the name (seen only here) and location (shown publicly). The same code works for both.")}<br />
        {t("到期", "Expires")} {unlimited(dialog.expiresAt) ? t("不限", "Never") : date(dialog.expiresAt)} · {t("可裝", "Hosts")} {dialog.usesLeft < 0 ? t("不限", "No limit") : dialog.usesLeft} · {dialog.autoApprove ? t("裝好就公開", "Public once installed") : t("需要核准", "Needs approval")}</p>
      <div className="nu-dialog-foot">
        <Link className="nu-btn" to="/nodes/guide" onClick={close}><BookOpen size={16} />{t("看安裝步驟", "Installation steps")}</Link>
        <button type="button" className="nu-btn pri" onClick={close}>{t("我已複製", "Done")}</button>
      </div>
    </Modal>}

    {dialog?.kind === "edit" && <Modal onClose={close}>
      <h2>{t("修改節點", "Edit node")}</h2>
      <div className="nu-form">
        <label className="nu-field">{t("名稱（只有管理頁看得到，公開頁顯示 GPU 編號）", "Name (only here; public page shows a GPU number)")}<input type="text" maxLength={40} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></label>
        <label className="nu-field">{t("位置（公開顯示）", "Location (public)")}<input type="text" maxLength={40} value={form.place} placeholder={t("例如 教安組", "e.g. office")} onChange={e => setForm({ ...form, place: e.target.value })} /></label>
      </div>
      <div className="nu-dialog-foot">
        <button type="button" className="nu-btn" onClick={close}>{t("取消", "Cancel")}</button>
        <button type="button" className="nu-btn pri" disabled={!form.name.trim()} onClick={async () => {
          const changes: Record<string, string> = {};
          if (form.name.trim() !== dialog.node.name) changes.name = form.name.trim();
          if (form.place.trim() !== dialog.node.place) changes.place = form.place.trim();
          if (Object.keys(changes).length) await call("PATCH", `${base}/agent-nodes/${dialog.node.id}`, changes);
          close();
        }}>{t("儲存", "Save")}</button>
      </div>
    </Modal>}

    {dialog?.kind === "key" && <Modal onClose={close}>
      <h2>{t("產生協作者金鑰", "Create a contributor key")}</h2>
      <label className="nu-field">{t("協作者名稱（只有你看得到）", "Name (seen only by admins)")}<input type="text" maxLength={40} value={form.keyName} placeholder={t("例如 協作者A", "e.g. Contributor A")} onChange={e => setForm({ ...form, keyName: e.target.value })} /></label>
      <div className="nu-dialog-foot">
        <button type="button" className="nu-btn" onClick={close}>{t("取消", "Cancel")}</button>
        <button type="button" className="nu-btn pri" disabled={!form.keyName.trim()} onClick={async () => {
          const r = await call("POST", "/api/admin/agent-contributors", { name: form.keyName });
          if (r) setDialog({ kind: "key-made", ...r }); else close();
        }}>{t("產生", "Create")}</button>
      </div>
    </Modal>}

    {dialog?.kind === "key-made" && <Modal onClose={close}>
      <h2>{t(`給「${dialog.name}」的金鑰`, `Key for ${dialog.name}`)}</h2>
      <p className="nu-alert">{t("金鑰只會顯示這一次。請私訊給對方，並告訴他到下面的網址登入。", "Shown only once. Send it privately with the sign-in address below.")}</p>
      <CopyBox text={dialog.key} />
      <CopyBox text={`${location.origin}/nodes`} />
      <div className="nu-dialog-foot"><button type="button" className="nu-btn pri" onClick={close}>{t("我已複製", "Done")}</button></div>
    </Modal>}

    {dialog?.kind === "confirm" && <Modal onClose={close}>
      <h2>{dialog.title}</h2>
      <p className="nu-note">{dialog.body}</p>
      <div className="nu-dialog-foot">
        <button type="button" className="nu-btn" onClick={close}>{t("取消", "Cancel")}</button>
        <button type="button" className="nu-btn pri" style={{ background: "var(--critical)", borderColor: "var(--critical)", color: "#fff" }} onClick={async () => { await dialog.run(); close(); }}>{dialog.action}</button>
      </div>
    </Modal>}
  </main>;
}
