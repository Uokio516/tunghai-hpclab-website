import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Database } from "sqlite";

// Self-registering GPU hosts (agent/hpclab_agent.py).
//
// A host enrols once with a short-lived enrolment code and receives its own
// token; only the token's SHA-256 is stored. Every later report carries that
// token. New hosts wait as "pending" until an admin approves them, so a leaked
// enrolment code can at worst queue requests, never put cards on the public page.
//
// Nothing here trusts the host: every string is length-limited and IP-free,
// every number must be finite and non-negative, and a report can only change
// the host it authenticates as. Measurements live in memory; the database
// keeps identity, approval state and the last known hardware, so a host whose
// driver is broken (or that is offline) still shows what it has.

export const AGENT_PROTOCOL = 1;
const FRESH_MS = 120_000;
const MIN_REPORT_GAP_MS = 2_000;
const LAST_SEEN_WRITE_MS = 60_000;
const MAX_GPUS = 16;

export type NodeStatus = "pending" | "approved" | "hidden" | "revoked";
export type GpuStatus = "ok" | "driver-mismatch" | "driver-unavailable" | "no-driver" | "no-gpu" | "timeout" | "error";
const GPU_STATUSES: GpuStatus[] = ["ok", "driver-mismatch", "driver-unavailable", "no-driver", "no-gpu", "timeout", "error"];

type SpecGpu = { index: string; uuid: string; model: string; memTotal: number | null };
type Row = {
  id: string; name: string; place: string; status: NodeStatus; token_hash: string;
  enrolled_at: string; approved_at: string | null; last_seen: string | null;
  hostname: string | null; os: string | null; agent_version: string | null; driver: string | null;
  cpu: string | null; cpu_threads: number | null; ram_bytes: number | null; spec_json: string;
  contributor_id: number | null;
};
type LiveGpu = SpecGpu & {
  util: number | null; memUsed: number | null; temp: number | null; power: number | null; powerLimit: number | null;
};
type Live = {
  receivedAt: number; sampledAt: string; gpuStatus: GpuStatus; gpuMessage: string | null;
  cpuPercent: number | null; ramUsed: number | null; ramTotal: number | null; gpus: LiveGpu[];
};
type Node = Omit<Row, "spec_json"> & { spec: SpecGpu[] };

const IP = /\b(?:\d{1,3}\.){3}\d{1,3}\b|https?:\/\//i;
const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");
const num = (v: unknown, max = Number.MAX_SAFE_INTEGER): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : null;
// CPU/GPU shared-memory boards (DGX Spark GB10, Jetson Thor/Orin): nvidia-smi has
// no memory total for them, so the system RAM is the GPU's memory.
const isUnified = (g: { model: string; memTotal?: number | null }) => !g.memTotal && /GB10|Thor|Orin|Jetson/i.test(g.model);
// Installed RAM as sold (128 GB), from what the OS reports (119.7 GiB).
const SIZES = [4, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024, 1536, 2048];
const nominalGB = (bytes: number | null | undefined) => {
  if (!bytes) return null;
  const gib = bytes / 1024 ** 3;
  return SIZES.find(s => s >= gib - 0.5) ?? Math.round(gib);
};
const unifiedGB = (n: { ram_bytes?: number | null }) => nominalGB(n.ram_bytes);
export const NEVER_EXPIRES = "9999-12-31T23:59:59.000Z";
export const UNLIMITED_USES = -1;
const int = (v: unknown, max: number): number | null => { const n = num(v, max); return n == null ? null : Math.round(n); };
export function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim();
  return s && s.length <= max && !IP.test(s) ? s : null;
}
const sameSecret = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
function parseSpec(raw: string): SpecGpu[] {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
}
function specGpus(list: unknown): SpecGpu[] {
  const seen = new Set<string>();
  return (Array.isArray(list) ? list : []).slice(0, MAX_GPUS).flatMap((g: any) => {
    const uuid = cleanText(g?.uuid, 80), model = cleanText(g?.name ?? g?.model, 80);
    const index = typeof g?.index === "number" || typeof g?.index === "string" ? String(g.index) : "";
    if (!uuid || !model || !/^\d{1,2}$/.test(index) || seen.has(uuid)) return [];
    seen.add(uuid);
    return [{ index, uuid, model, memTotal: num(g?.memTotal) }];
  }).sort((a, b) => Number(a.index) - Number(b.index));
}
const specKey = (spec: SpecGpu[]) => spec.map(g => `${g.index}|${g.uuid}|${g.model}|${g.memTotal}`).join(";");

export type Clock = () => number;

// Public cards show one plain place name, whichever source the machine comes from
// (exporter, device list or self-registration), so a room is never listed twice.
const PLACES: Record<string, string> = {
  "LIB Server Room": "圖書館機房", "LIB Corridor": "圖書館機房", "LIS-SR": "圖書館機房", "Office": "辦公室",
  "ST312": "ST312 研究室", "ST429": "ST429 研究室", "ST430": "ST430 機房",
};
export const placeName = (location: string | null | undefined) => {
  const text = (location ?? "").trim();
  // Typed by hand on self-registered machines: "st 430" is the same room as "ST430".
  const room = /^st\s*-?\s*(\d{3})$/i.exec(text);
  const key = room ? `ST${room[1]}` : text;
  return PLACES[key] ?? key;
};

export class NodeRegistry {
  private nodes = new Map<string, Node>();
  private byToken = new Map<string, string>();
  private live = new Map<string, Live>();
  private lastWrite = new Map<string, number>();
  private enrolAttempts = new Map<string, number[]>();

  constructor(private db: Database, private now: Clock = Date.now) {}

  private timer: ReturnType<typeof setInterval> | null = null;

  // The site runs several replicas on one SQLite file. Each keeps its own cache,
  // so it re-reads the table every few seconds: an approval, deletion or token
  // revocation made through one replica holds on all of them within ~3 s.
  async init(syncMs = 3000) {
    await this.db.exec("PRAGMA busy_timeout = 5000");
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_nodes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, place TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        enrolled_at TEXT NOT NULL, approved_at TEXT, last_seen TEXT,
        hostname TEXT, os TEXT, agent_version TEXT, driver TEXT,
        cpu TEXT, cpu_threads INTEGER, ram_bytes INTEGER,
        spec_json TEXT NOT NULL DEFAULT '[]', code_id INTEGER
      );
      CREATE TABLE IF NOT EXISTS agent_enrol_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, code_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
        uses_left INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS agent_contributors (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
      );
    `);
    // Columns added after the first release; ALTER only what an older database lacks.
    const addColumn = async (table: string, column: string, type: string) => {
      const cols = await this.db.all<{ name: string }[]>(`PRAGMA table_info(${table})`);
      if (!cols.some(c => c.name === column)) await this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    };
    await addColumn("agent_nodes", "contributor_id", "INTEGER");
    await addColumn("agent_enrol_codes", "contributor_id", "INTEGER");
    await addColumn("agent_enrol_codes", "auto_approve", "INTEGER NOT NULL DEFAULT 0");
    await this.reload();
    if (syncMs > 0 && !this.timer) {
      this.timer = setInterval(() => { this.reload().catch(error => console.error("agent registry sync failed", error)); }, syncMs);
      this.timer.unref?.();
    }
  }

  private async reload() {
    const rows = await this.db.all<Row[]>("SELECT * FROM agent_nodes");
    const nodes = new Map<string, Node>(), byToken = new Map<string, string>();
    for (const { spec_json, ...row } of rows) {
      nodes.set(row.id, { ...row, spec: parseSpec(spec_json) });
      byToken.set(row.token_hash, row.id);
    }
    this.nodes = nodes; this.byToken = byToken;
    for (const id of [...this.live.keys()]) if (!nodes.has(id) || nodes.get(id)!.status === "revoked") this.live.delete(id);
  }

  get hasVisible() { return [...this.nodes.values()].some(n => n.status === "approved"); }

  // ---- enrolment -----------------------------------------------------------
  allowEnrolAttempt(source: string): boolean {
    const t = this.now(), window = 3_600_000;
    const recent = (this.enrolAttempts.get(source) ?? []).filter(x => t - x < window);
    if (this.enrolAttempts.size > 5000) this.enrolAttempts.clear();
    if (recent.length >= 20) { this.enrolAttempts.set(source, recent); return false; }
    recent.push(t); this.enrolAttempts.set(source, recent);
    return true;
  }

  // days = 0 (or "never") makes a code that never expires; uses = 0 (or "unlimited")
  // makes one that never runs out, stored as uses_left = -1. Such a code ends only
  // when someone disables it.
  // Codes from a contributor always auto-approve: their hosts go public as soon
  // as they report. Admin codes auto-approve only when asked.
  async createCode(label: unknown, days: unknown, uses: unknown, owner: { contributorId?: number; autoApprove?: boolean } = {}) {
    const name = cleanText(label, 60) ?? "enrolment";
    const never = days === 0 || days === "0" || days === "never";
    const unlimited = uses === 0 || uses === "0" || uses === "unlimited";
    const d = int(days, 30) || 7, u = unlimited ? UNLIMITED_USES : int(uses, owner.contributorId ? 20 : 50) || 5;
    if (owner.contributorId != null) {
      const active = await this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_enrol_codes WHERE contributor_id=? AND revoked=0 AND uses_left<>0 AND expires_at>?",
        [owner.contributorId, new Date(this.now()).toISOString()]);
      if ((active?.n ?? 0) >= 10) return null;
    }
    // base64url can start with "-", which command lines read as an option: draw again.
    let code = randomBytes(12).toString("base64url");
    while (code.startsWith("-")) code = randomBytes(12).toString("base64url");
    const created = new Date(this.now());
    const expires = never ? new Date(NEVER_EXPIRES) : new Date(created.getTime() + d * 86_400_000);
    const auto = owner.contributorId != null || owner.autoApprove === true;
    await this.db.run("INSERT INTO agent_enrol_codes (code_hash,label,created_at,expires_at,uses_left,contributor_id,auto_approve) VALUES (?,?,?,?,?,?,?)",
      [hash(code), name, created.toISOString(), expires.toISOString(), u, owner.contributorId ?? null, auto ? 1 : 0]);
    return { code, label: name, expiresAt: expires.toISOString(), usesLeft: u, autoApprove: auto };
  }

  async listCodes(contributorId?: number) {
    const rows = contributorId == null
      ? await this.db.all("SELECT c.*, p.name AS owner FROM agent_enrol_codes c LEFT JOIN agent_contributors p ON p.id=c.contributor_id ORDER BY c.id DESC LIMIT 50")
      : await this.db.all("SELECT c.*, NULL AS owner FROM agent_enrol_codes c WHERE c.contributor_id=? ORDER BY c.id DESC LIMIT 50", [contributorId]);
    return rows.map((c: any) => ({ id: c.id, label: c.label, createdAt: c.created_at, expiresAt: c.expires_at, usesLeft: c.uses_left,
      autoApprove: !!c.auto_approve, owner: c.owner ?? null,
      active: !c.revoked && c.uses_left !== 0 && Date.parse(c.expires_at) > this.now() }));
  }

  async revokeCode(id: number, contributorId?: number) {
    const r = contributorId == null
      ? await this.db.run("UPDATE agent_enrol_codes SET revoked=1 WHERE id=?", [id])
      : await this.db.run("UPDATE agent_enrol_codes SET revoked=1 WHERE id=? AND contributor_id=?", [id, contributorId]);
    return (r.changes ?? 0) > 0;
  }

  // ---- contributors ----------------------------------------------------------
  // A contributor key manages only the hosts enrolled with that contributor's own
  // codes. It cannot see messages, members, other hosts or other contributors.
  async createContributor(nameRaw: unknown) {
    const name = cleanText(nameRaw, 40);
    if (!name) return null;
    const key = `hpc_${randomBytes(24).toString("base64url")}`;
    await this.db.run("INSERT INTO agent_contributors (name,key_hash,created_at) VALUES (?,?,?)", [name, hash(key), new Date(this.now()).toISOString()]);
    return { name, key };
  }

  async listContributors() {
    const rows = await this.db.all("SELECT id,name,created_at,revoked FROM agent_contributors ORDER BY id");
    return rows.map((c: any) => ({ id: c.id, name: c.name, createdAt: c.created_at, active: !c.revoked,
      nodes: [...this.nodes.values()].filter(n => n.contributor_id === c.id).length }));
  }

  // Revoking a contributor stops the key and its unused codes. Hosts already
  // installed keep reporting; the admin decides whether to hide them.
  async revokeContributor(id: number) {
    const r = await this.db.run("UPDATE agent_contributors SET revoked=1 WHERE id=?", [id]);
    await this.db.run("UPDATE agent_enrol_codes SET revoked=1 WHERE contributor_id=?", [id]);
    return (r.changes ?? 0) > 0;
  }

  async authenticateContributor(header: unknown): Promise<{ id: number; name: string } | null> {
    if (typeof header !== "string" || !/^hpc_[A-Za-z0-9_-]{20,80}$/.test(header)) return null;
    const row = await this.db.get<{ id: number; name: string }>("SELECT id,name FROM agent_contributors WHERE key_hash=? AND revoked=0", [hash(header)]);
    return row ?? null;
  }

  owns(nodeId: string, contributorId: number) { return this.nodes.get(nodeId)?.contributor_id === contributorId; }

  // Returns null when the code is wrong, used up or expired (the caller answers 401).
  async enrol(body: any): Promise<{ nodeId: string; token: string; status: NodeStatus } | "invalid" | null> {
    if (!body || typeof body !== "object" || typeof body.code !== "string" || body.code.length > 100) return "invalid";
    const name = cleanText(body.name, 40);
    if (!name) return "invalid";
    const codeHash = hash(body.code.trim());
    const nowIso = new Date(this.now()).toISOString();
    // One statement decides and spends the code, so two installs cannot share its last use.
    const spent = await this.db.run(
      "UPDATE agent_enrol_codes SET uses_left = CASE WHEN uses_left > 0 THEN uses_left - 1 ELSE uses_left END WHERE code_hash=? AND revoked=0 AND uses_left <> 0 AND expires_at > ?",
      [codeHash, nowIso]);
    if (!spent.changes) return null;
    const code = await this.db.get<{ id: number; contributor_id: number | null; auto_approve: number }>(
      "SELECT id,contributor_id,auto_approve FROM agent_enrol_codes WHERE code_hash=?", [codeHash]);
    if (code?.contributor_id != null) {
      const owner = await this.db.get("SELECT id FROM agent_contributors WHERE id=? AND revoked=0", [code.contributor_id]);
      const count = [...this.nodes.values()].filter(n => n.contributor_id === code.contributor_id && n.status !== "revoked").length;
      if (!owner || count >= 100) return null;
    }
    const status: NodeStatus = code?.auto_approve ? "approved" : "pending";
    const id = `node-${randomBytes(4).toString("hex")}`;
    const token = `hpn_${randomBytes(32).toString("base64url")}`;
    const spec = specGpus(body.gpus);
    await this.db.run(`INSERT INTO agent_nodes (id,name,place,status,token_hash,enrolled_at,approved_at,hostname,os,agent_version,cpu,cpu_threads,ram_bytes,spec_json,code_id,contributor_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [id, name, cleanText(body.place, 40) ?? "", status, hash(token), nowIso, status === "approved" ? nowIso : null,
      cleanText(body.hostname, 64), cleanText(body.os, 80), cleanText(body.agentVersion, 20),
      cleanText(body.cpu, 120), int(body.cpuThreads, 4096), int(body.ramBytes, 2 ** 53), JSON.stringify(spec), code?.id ?? null, code?.contributor_id ?? null]);
    await this.reload();
    return { nodeId: id, token, status };
  }

  // ---- reports -------------------------------------------------------------
  authenticate(header: unknown): Node | null {
    const token = typeof header === "string" ? header.match(/^Bearer (hpn_[A-Za-z0-9_-]{20,100})$/)?.[1] : undefined;
    if (!token) return null;
    const digest = hash(token);
    const id = this.byToken.get(digest);
    const node = id ? this.nodes.get(id) : undefined;
    if (!node || node.status === "revoked" || !sameSecret(node.token_hash, digest)) return null;
    return node;
  }

  async report(node: Node, body: any): Promise<"ok" | "too-fast" | "invalid"> {
    if (!body || typeof body !== "object" || body.v !== AGENT_PROTOCOL) return "invalid";
    const t = this.now();
    const previous = this.live.get(node.id);
    if (previous && t - previous.receivedAt < MIN_REPORT_GAP_MS) return "too-fast";
    const stamp = typeof body.sampledAt === "string" ? Date.parse(body.sampledAt) : NaN;
    // A host clock that is off is common; trust our own receive time instead of rejecting.
    const sampledAt = new Date(Number.isFinite(stamp) && Math.abs(t - stamp) < 300_000 ? stamp : t).toISOString();
    const gpuStatus: GpuStatus = GPU_STATUSES.includes(body.gpuStatus) ? body.gpuStatus : "error";
    const sys = body.system && typeof body.system === "object" ? body.system : {};
    const ramTotal = num(sys.memTotal), ramAvail = num(sys.memAvailable);
    const cpu = num(sys.cpuPercent, 100);
    const reported = gpuStatus === "ok" ? specGpus(body.gpus) : [];
    const values = new Map<string, any>((Array.isArray(body.gpus) ? body.gpus : []).slice(0, MAX_GPUS)
      .map((g: any) => [String(g?.uuid ?? ""), g]));
    const gpus: LiveGpu[] = reported.map(g => {
      const raw = values.get(g.uuid) ?? {};
      return { ...g, util: num(raw.util, 1), memUsed: num(raw.memUsed), temp: num(raw.temp, 200),
        power: num(raw.power, 5000), powerLimit: num(raw.powerLimit, 5000) };
    });
    this.live.set(node.id, { receivedAt: t, sampledAt, gpuStatus,
      gpuMessage: gpuStatus === "ok" ? null : cleanText(body.gpuMessage, 200),
      cpuPercent: cpu, ramTotal, ramUsed: ramTotal != null && ramAvail != null ? Math.max(0, ramTotal - ramAvail) : null, gpus });

    // Persist what changed: hardware only from a good GPU reading, so a broken
    // driver never erases the cards; last_seen at most once a minute.
    const updates: string[] = [], args: unknown[] = [];
    const set = (col: string, v: unknown) => { updates.push(`${col}=?`); args.push(v); };
    if (gpuStatus === "ok" && reported.length && specKey(reported) !== specKey(node.spec)) set("spec_json", JSON.stringify(reported));
    if (gpuStatus === "no-gpu" && node.spec.length) set("spec_json", "[]");
    const driver = cleanText(body.driver, 40), agent = cleanText(body.agentVersion, 20);
    if (driver && driver !== node.driver) set("driver", driver);
    if (agent && agent !== node.agent_version) set("agent_version", agent);
    if (t - (this.lastWrite.get(node.id) ?? 0) >= LAST_SEEN_WRITE_MS || updates.length) set("last_seen", new Date(t).toISOString());
    if (updates.length) {
      try {
        await this.db.run(`UPDATE agent_nodes SET ${updates.join(",")} WHERE id=?`, [...args, node.id]);
        this.lastWrite.set(node.id, t);
        await this.reload();
      } catch (error) { console.error("agent node update failed", error); }
    }
    return "ok";
  }

  // ---- admin ---------------------------------------------------------------
  async update(id: string, body: any): Promise<boolean> {
    const node = this.nodes.get(id);
    if (!node || !body || typeof body !== "object") return false;
    const updates: string[] = [], args: unknown[] = [];
    if (body.name !== undefined) { const v = cleanText(body.name, 40); if (!v) return false; updates.push("name=?"); args.push(v); }
    if (body.place !== undefined) { const v = body.place === "" ? "" : cleanText(body.place, 40); if (v == null) return false; updates.push("place=?"); args.push(v); }
    if (body.status !== undefined) {
      if (!["pending", "approved", "hidden"].includes(body.status) || node.status === "revoked") return false;
      updates.push("status=?"); args.push(body.status);
      if (body.status === "approved" && !node.approved_at) { updates.push("approved_at=?"); args.push(new Date(this.now()).toISOString()); }
    }
    if (!updates.length) return false;
    await this.db.run(`UPDATE agent_nodes SET ${updates.join(",")} WHERE id=?`, [...args, id]);
    await this.reload();
    return true;
  }

  async revoke(id: string) {
    const r = await this.db.run("UPDATE agent_nodes SET status='revoked' WHERE id=?", [id]);
    this.live.delete(id);
    await this.reload();
    return (r.changes ?? 0) > 0;
  }

  async remove(id: string) {
    const r = await this.db.run("DELETE FROM agent_nodes WHERE id=?", [id]);
    this.live.delete(id);
    await this.reload();
    return (r.changes ?? 0) > 0;
  }

  adminList(contributorId?: number) {
    return [...this.nodes.values()].filter(n => contributorId == null || n.contributor_id === contributorId).sort((a, b) => a.enrolled_at.localeCompare(b.enrolled_at)).map(n => {
      const view = this.view(n, true);
      const l = this.live.get(n.id);
      return { ...view, status: n.status, name: n.name, enrolledAt: n.enrolled_at, approvedAt: n.approved_at,
        hostname: n.hostname, agentVersion: n.agent_version, driver: n.driver, contributorId: n.contributor_id,
        gpuStatus: l && this.now() - l.receivedAt < FRESH_MS ? l.gpuStatus : null, gpuMessage: l?.gpuMessage ?? null };
    });
  }

  // ---- public view -----------------------------------------------------------
  // Same shape as the live machines in /api/gpus. Visitors get a model-based
  // number from the caller's namer and the admin-set place; never the host name.
  // A host named in the public form ("5080-1": its GPU model and a number) keeps
  // that name when it is free, or reserved by a machine it replaces. Any other name
  // could be a person's, so those hosts get the next free number instead.
  publicHosts(admin: boolean, names: { next: (prefix: string) => string; claim: (name: string) => boolean }, modelName: (model: string) => string) {
    const hosts = [...this.nodes.values()]
      .filter(n => n.status === "approved")
      .sort((a, b) => (a.approved_at ?? "").localeCompare(b.approved_at ?? "") || a.id.localeCompare(b.id));
    const prefixOf = (n: Node) => n.spec[0] ? modelName(n.spec[0].model) : "Server";
    const claimed = new Map<string, string>();
    for (const n of hosts) {
      const p = prefixOf(n), name = n.name.trim(), num = name.slice(p.length + 1);
      if (name.slice(0, p.length + 1).toLowerCase() !== `${p}-`.toLowerCase() || !/^\d{1,3}$/.test(num) || Number(num) < 1) continue;
      const wanted = `${p}-${Number(num)}`;
      if (names.claim(wanted)) claimed.set(n.id, wanted);
    }
    return hosts.map(n => {
      const v = this.view(n, admin);
      return { ...v, label: admin ? n.name : claimed.get(n.id) ?? names.next(prefixOf(n)) };
    });
  }

  /** Hardware per approved host for the whole-lab totals (never sent to visitors as is). */
  capacity() {
    return [...this.nodes.values()].filter(n => n.status === "approved").map(n => {
      const unified = n.spec.filter(g => isUnified(g)).length ? unifiedGB(n) : 0;
      return { place: placeName(n.place), gpus: n.spec.map(g => ({ vramGB: isUnified(g) || !g.memTotal ? null : Math.round(g.memTotal / 1024 ** 3) })),
        cpuThreads: n.cpu_threads ?? null, ramGB: nominalGB(n.ram_bytes), unifiedMemoryGB: unified };
    });
  }

  private view(n: Node, admin: boolean) {
    const t = this.now();
    const l = this.live.get(n.id);
    const online = !!l && t - l.receivedAt < FRESH_MS;
    const ok = online && l!.gpuStatus === "ok";
    const missing = ok && n.spec.some(g => !l!.gpus.find(x => x.uuid === g.uuid));
    const reason = !online ? "stale" : l!.gpuStatus === "ok" ? null : l!.gpuStatus;
    const telemetryStatus = !online ? "awaiting-data"
      : l!.gpuStatus === "driver-mismatch" ? "driver-mismatch"
      : l!.gpuStatus === "ok" || l!.gpuStatus === "no-gpu" ? (missing ? "gpu-error" : "healthy") : "gpu-error";
    const gpus = n.spec.map(g => {
      const m = ok ? l!.gpus.find(x => x.uuid === g.uuid) : undefined;
      const unified = isUnified(g);
      return { index: g.index, model: g.model, name: g.model, driver: admin ? n.driver ?? undefined : undefined,
        vramGB: !unified && g.memTotal ? Math.round(g.memTotal / 1024 ** 3) : null, class: "consumer",
        memoryType: unified ? "unified" : "dedicated", unifiedMemoryGB: unified ? unifiedGB(n) : null,
        sampledAt: m ? l!.sampledAt : null, util: m?.util ?? null, utilAvailable: true,
        utilUnavailableReason: m ? (m.util == null ? "unsupported" : null) : reason ?? "gpu-missing",
        memUsed: m?.memUsed ?? null, memTotal: m?.memTotal ?? g.memTotal, temp: m?.temp ?? null,
        power: m?.power ?? null, powerLimit: m?.powerLimit ?? null };
    });
    return {
      id: n.id, place: placeName(n.place), virtual: false, monitored: true, agent: true,
      gpuSpec: n.spec.map(g => g.model), online, telemetryStatus, telemetryCode: null,
      cpuPercent: online ? l!.cpuPercent : null, systemSampledAt: online ? l!.sampledAt : null,
      ramUsed: online ? l!.ramUsed : null, ramTotal: online ? l!.ramTotal : null,
      lastSeen: l ? new Date(l.receivedAt).toISOString() : n.last_seen, checkedAt: l ? new Date(l.receivedAt).toISOString() : null,
      gpus,
      ...(admin ? { cpu: n.cpu, cpuThreads: n.cpu_threads, ramGB: n.ram_bytes ? Math.round(n.ram_bytes / 1024 ** 3) : null, os: n.os } : {}),
    };
  }
}
