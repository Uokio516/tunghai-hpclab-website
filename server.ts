import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import { fileURLToPath } from "url";
import sqlite3 from "sqlite3";
import { open } from "sqlite";
import fs from "fs";
import net from "net";
import { timingSafeEqual } from "node:crypto";
import { freshGpuTelemetry, sanitizeGpuTelemetry, type GpuTelemetry } from "./gpu-telemetry";
import { ExporterCollector, loadExporterTargets } from "./exporter-collector";
import { NodeRegistry } from "./node-registry";
import { ThuGaSource } from "./thu-ga";
import { createHash } from "node:crypto";
import publicationDefault from "./src/data/publications.default.json";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// No hardcoded fallback: the admin password comes only from the
// ADMIN_PASSWORD env var (see .env.example). If it's unset, admin auth
// fails closed rather than falling back to a known default.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

// Monitoring APIs answer everyone, but only an admin gets the real machine names.
function isAdmin(req: express.Request): boolean {
  const supplied = req.headers["x-admin-password"];
  if (!ADMIN_PASSWORD || typeof supplied !== "string") return false;
  const expected = Buffer.from(ADMIN_PASSWORD), actual = Buffer.from(supplied);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function checkAdminAuth(req: express.Request, res: express.Response): boolean {
  const pwd = (req.headers["x-admin-password"] as string) || (req.query.pwd as string);
  if (!ADMIN_PASSWORD || pwd !== ADMIN_PASSWORD) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

// Prometheus labels the card "RTX4070TiS" while the inventory spells it
// "RTX 4070 Ti SUPER". Fold both spellings onto one name so a card is not counted
// twice under two labels.
function canonicalGpu(raw: string): string {
  const compact = String(raw).toUpperCase().replace(/[\s_-]/g, "");
  const m = compact.match(/^(RTX|GTX)(\d{3,4})(TI)?(S|SUPER)?$/);
  if (m) {
    return [m[1] === "RTX" ? "RTX" : "GTX", m[2], m[3] ? "Ti" : "", m[4] ? "SUPER" : ""]
      .filter(Boolean)
      .join(" ");
  }
  return String(raw).trim();
}

// Public pages never name a person or a host. Machines are numbered by GPU model
// ("5090-1", "4060 Ti-2"), VMs and GPU-less hosts by kind, in a fixed order so a
// card keeps its name across refreshes.
function publicGpuName(model: string): string {
  // GB10 is the chip; the machine people know is the NVIDIA DGX Spark.
  if (/\bGB10\b/i.test(model)) return "DGX Spark";
  return canonicalGpu(model)
    .replace(/^(?:NVIDIA\s+)?(?:GeForce\s+)?(?:RTX|GTX)\s+/i, "")
    .replace(/^NVIDIA\s+/i, "")
    .replace(/\s+\d+\s*GB$/i, "")
    .trim() || "GPU";
}

// Hands out "5080-1", "5080-2", ... per model and never gives one name twice.
// reserve() holds a number for a hidden machine; claim() lets a host take a name
// that is free or reserved, so a reinstalled machine can keep its old number.
function publicNamer() {
  const counts = new Map<string, number>();
  const taken = new Set<string>();
  const reserved = new Set<string>();
  const key = (name: string) => name.toLowerCase();
  const next = (prefix: string) => {
    let n = counts.get(prefix) ?? 0, name: string;
    do name = `${prefix}-${++n}`; while (taken.has(key(name)));
    counts.set(prefix, n);
    taken.add(key(name));
    return name;
  };
  const reserve = (name: string) => { reserved.add(key(name)); };
  const claim = (name: string) => {
    if (taken.has(key(name)) && !reserved.delete(key(name))) return false;
    taken.add(key(name));
    return true;
  };
  return { next, reserve, claim };
}

// The cluster snapshot is hand-written with real node and VM names. Generic
// hypervisor names (pve1, cc1) say nothing about anyone and stay; the rest become
// node-1 / VM-1, and every other mention of a renamed host follows.
function anonymizeClusterStatus(body: string): string {
  const data = JSON.parse(body);
  const renamed = new Map<string, string>();
  let vms = 0;
  for (const cluster of data.clusters ?? []) {
    (cluster.nodes ?? []).forEach((node: any, i: number) => {
      if (typeof node.name !== "string" || /^(?:pve|cc)\d+$/.test(node.name)) return;
      const alias = `node-${i + 1}`;
      renamed.set(node.name, alias);
      node.name = alias;
    });
    for (const vm of cluster.vms ?? []) {
      if (typeof vm.name !== "string") continue;
      const alias = `VM-${++vms}`;
      renamed.set(vm.name, alias);
      vm.name = alias;
    }
    for (const vm of cluster.vms ?? []) {
      if (renamed.has(vm.node)) vm.node = renamed.get(vm.node);
    }
  }
  // Short names such as "pk" would also match ordinary words, so only names long
  // enough to be unambiguous are rewritten inside free text.
  const names = [...renamed.keys()].filter(name => name.length >= 4).sort((a, b) => b.length - a.length);
  const scrub = (value: any): any => {
    if (typeof value === "string") return names.reduce((text, name) => text.split(name).join(renamed.get(name)!), value);
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
    return value;
  };
  return JSON.stringify(scrub(data));
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3000;
  const exporterCollector = new ExporterCollector(loadExporterTargets());

  app.post("/api/internal/exporter-telemetry", (req, res, next) => {
    const configured = process.env.EXPORTER_PUSH_TOKEN;
    const supplied = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!configured || !supplied) return res.status(401).json({ error: "Unauthorized" });
    const expected = Buffer.from(configured), actual = Buffer.from(supplied);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return res.status(401).json({ error: "Unauthorized" });
    next();
  }, express.json({ limit: "2mb" }), (req, res) => {
    const { machineId, kind, metrics, sampledAt } = req.body ?? {};
    if (typeof machineId !== "string" || !["node", "nvidia"].includes(kind) || typeof metrics !== "string"
      || (sampledAt != null && typeof sampledAt !== "string")) return res.status(400).json({ error: "Invalid telemetry" });
    if (!exporterCollector.ingestPush(machineId, kind, metrics, sampledAt)) return res.status(404).json({ error: "Telemetry target unavailable" });
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true });
  }, (error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error?.type === "entity.too.large" ? 413 : 400).json({ error: "Invalid telemetry payload" });
  });

  app.use(express.json());
  app.get("/api/publications", async (_req,res) => {
    try {
      const base = process.env.MEMBER_SERVICE_URL;
      const token = process.env.MEMBER_SERVICE_TOKEN;
      if (!base || !token) throw new Error("Publication service unavailable");
      const url = new URL(base); url.pathname="/publications"; url.search="";
      const response = await fetch(url,{ headers:{authorization:`Bearer ${token}`},signal:AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error("Publication service unavailable");
      const data = await response.json();
      if (!Array.isArray(data.publications) || !data.publications.length) throw new Error("Invalid publication cache");
      res.setHeader("Cache-Control","public, max-age=300");res.json(data);
    } catch {
      res.setHeader("Cache-Control","public, max-age=60");
      res.json({...publicationDefault,syncDelayed:true});
    }
  });

  // Member accounts, consent and avatars have their own single-writer PVC.
  // Only the website is public; the internal service accepts a private token.
  app.use("/api/members", express.raw({ type: ["image/jpeg", "image/png", "image/webp"], limit: "5mb" }), async (req, res) => {
    const base = process.env.MEMBER_SERVICE_URL;
    const serviceToken = process.env.MEMBER_SERVICE_TOKEN;
    if (!base || !serviceToken) return res.status(503).json({ error: "成員服務尚未啟用" });
    let path: string;
    try { path = decodeURIComponent(req.path); }
    catch { return res.status(400).json({ error: "Invalid path" }); }
    if (/^\/admin(?:\/|$)/.test(path) && (!ADMIN_PASSWORD || req.headers["x-admin-password"] !== ADMIN_PASSWORD)) return res.status(401).json({ error: "Unauthorized" });
    if (!["GET", "HEAD"].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin) {
        try { if (new URL(origin).host !== req.get("host")) return res.status(403).json({ error: "Invalid origin" }); }
        catch { return res.status(403).json({ error: "Invalid origin" }); }
      }
    }
    try {
      const url = new URL(base);
      url.pathname = req.path;
      url.search = new URL(req.url, "http://localhost").search;
      const image = Buffer.isBuffer(req.body);
      const upstream = await fetch(url, {
        method: req.method,
        headers: {
          authorization: `Bearer ${serviceToken}`,
          ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
          ...(!["GET", "HEAD"].includes(req.method) ? { "content-type": image ? String(req.headers["content-type"]) : "application/json" } : {}),
        },
        body: ["GET", "HEAD"].includes(req.method) ? undefined : image ? req.body : JSON.stringify(req.body ?? {}),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      const cookie = upstream.headers.get("set-cookie");
      if (cookie) res.setHeader("Set-Cookie", cookie);
      res.setHeader("Cache-Control", upstream.headers.get("cache-control") ?? "no-store");
      res.type(upstream.headers.get("content-type") ?? "application/json");
      res.status(upstream.status).send(Buffer.from(await upstream.arrayBuffer()));
    } catch { res.status(503).json({ error: "成員服務暫時無法連線" }); }
  });

  const dbPath =
    process.env.NODE_ENV === "production"
      ? path.join(process.cwd(), "data", "database.sqlite")
      : "./database.sqlite";

  const dataDir = path.dirname(dbPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const db = await open({
    filename: dbPath,
    driver: sqlite3.Database,
  });

  await db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // ---- Self-registering GPU hosts (node-registry.ts, agent/) ----------------
  const registry = new NodeRegistry(db);
  await registry.init();
  // 總務處運算設備（合作方 API）；未設 THU_GA_API_KEY 時不啟用。
  const thuGa = new ThuGaSource();
  thuGa.start();
  const agentDir = path.join(__dirname, "agent");
  // install.sh is served with the agent's SHA-256 written in, so a truncated or
  // swapped download is refused on the host before anything is installed.
  app.get("/agent/install.sh", (_req, res) => {
    try {
      const agent = fs.readFileSync(path.join(agentDir, "hpclab_agent.py"));
      const script = fs.readFileSync(path.join(agentDir, "install.sh"), "utf8")
        .replace("__AGENT_SHA256__", createHash("sha256").update(agent).digest("hex"));
      res.setHeader("Cache-Control", "no-store");
      res.type("text/x-shellscript").send(script);
    } catch { res.status(503).type("text/plain").send("agent unavailable\n"); }
  });
  // Windows installer: same checksum pinning as install.sh. Served as UTF-8 text so
  // PowerShell 5.1's Invoke-RestMethod hands it over as a string to run.
  app.get("/agent/install.ps1", (_req, res) => {
    try {
      const agent = fs.readFileSync(path.join(agentDir, "hpclab_agent.py"));
      const script = fs.readFileSync(path.join(agentDir, "install.ps1"), "utf8")
        .replace("__AGENT_SHA256__", createHash("sha256").update(agent).digest("hex"));
      res.setHeader("Cache-Control", "no-store");
      res.type("text/plain; charset=utf-8").send(script);
    } catch { res.status(503).type("text/plain").send("agent unavailable\n"); }
  });
  app.get("/agent/guide.md", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.type("text/markdown; charset=utf-8").sendFile(path.join(agentDir, "GUIDE.md"), err => { if (err && !res.headersSent) res.status(404).end(); });
  });
  app.get("/agent/hpclab_agent.py", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.type("text/x-python").sendFile(path.join(agentDir, "hpclab_agent.py"), err => { if (err && !res.headersSent) res.status(503).end(); });
  });
  const agentJson = express.json({ limit: "256kb" });
  const clientKey = (req: express.Request) => String(req.headers["x-real-ip"] ?? req.socket.remoteAddress ?? "unknown").slice(0, 64);
  app.post("/api/agent/enroll", agentJson, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!registry.allowEnrolAttempt(clientKey(req))) return res.status(429).json({ error: "Too many attempts" });
    try {
      const result = await registry.enrol(req.body);
      if (result === "invalid") return res.status(400).json({ error: "Invalid enrolment" });
      if (!result) return res.status(401).json({ error: "Enrolment code invalid or expired" });
      res.json(result);
    } catch (error) { console.error("agent enrol failed", error); res.status(500).json({ error: "Enrolment failed" }); }
  });
  app.post("/api/agent/report", (req, res, next) => {
    const node = registry.authenticate(req.headers.authorization);
    if (!node) return res.status(401).json({ error: "Unauthorized" });
    (req as any).agentNode = node;
    next();
  }, agentJson, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const node = (req as any).agentNode;
    const result = await registry.report(node, req.body);
    if (result === "invalid") return res.status(400).json({ error: "Invalid report" });
    if (result === "too-fast") return res.status(429).json({ error: "Too frequent" });
    res.json({ ok: true, status: node.status });
  });
  // A host removes itself on uninstall; it can only ever delete its own record.
  app.post("/api/agent/deregister", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const node = registry.authenticate(req.headers.authorization);
    if (!node) return res.status(401).json({ error: "Unauthorized" });
    await registry.remove(node.id);
    res.json({ ok: true });
  });
  // The same node-management routes serve two callers: the admin (all hosts,
  // X-Admin-Password) under /api/admin, and a contributor (X-Contributor-Key)
  // under /api/contributor, who only ever sees and changes hosts enrolled with
  // their own codes. Contributor codes auto-approve.
  type Scope = { contributorId?: number; contributorName?: string };
  const scoped = (kind: "admin" | "contributor", handler: (req: express.Request, res: express.Response, scope: Scope) => Promise<unknown>) =>
    async (req: express.Request, res: express.Response) => {
      res.setHeader("Cache-Control", "no-store");
      let scope: Scope = {};
      if (kind === "admin") {
        if (!isAdmin(req)) return res.status(401).json({ error: "Unauthorized" });
      } else {
        const who = await registry.authenticateContributor(req.headers["x-contributor-key"]);
        if (!who) {
          if (!registry.allowEnrolAttempt(`contributor:${clientKey(req)}`)) return res.status(429).json({ error: "Too many attempts" });
          return res.status(401).json({ error: "Unauthorized" });
        }
        scope = { contributorId: who.id, contributorName: who.name };
      }
      try { await handler(req, res, scope); } catch (error) { console.error("agent node admin error", error); res.status(500).json({ error: "Failed" }); }
    };
  const mine = (scope: Scope, id: string) => scope.contributorId == null || registry.owns(id, scope.contributorId);
  for (const [kind, base] of [["admin", "/api/admin"], ["contributor", "/api/contributor"]] as const) {
    app.get(`${base}/agent-nodes`, scoped(kind, async (_req, res, scope) => {
      res.json({ nodes: registry.adminList(scope.contributorId), codes: await registry.listCodes(scope.contributorId),
        ...(kind === "admin" ? { contributors: await registry.listContributors() } : { me: scope.contributorName }) });
    }));
    app.patch(`${base}/agent-nodes/:id`, agentJson, scoped(kind, async (req, res, scope) => {
      if (!mine(scope, req.params.id)) return res.status(404).json({ error: "Not found" });
      (await registry.update(req.params.id, req.body)) ? res.json({ ok: true }) : res.status(400).json({ error: "Invalid change" });
    }));
    app.post(`${base}/agent-nodes/:id/revoke`, scoped(kind, async (req, res, scope) => {
      if (!mine(scope, req.params.id)) return res.status(404).json({ error: "Not found" });
      (await registry.revoke(req.params.id)) ? res.json({ ok: true }) : res.status(404).json({ error: "Not found" });
    }));
    app.delete(`${base}/agent-nodes/:id`, scoped(kind, async (req, res, scope) => {
      if (!mine(scope, req.params.id)) return res.status(404).json({ error: "Not found" });
      (await registry.remove(req.params.id)) ? res.json({ ok: true }) : res.status(404).json({ error: "Not found" });
    }));
    app.post(`${base}/agent-codes`, agentJson, scoped(kind, async (req, res, scope) => {
      const code = await registry.createCode(req.body?.label, req.body?.days, req.body?.uses,
        { contributorId: scope.contributorId, autoApprove: req.body?.autoApprove === true });
      code ? res.json(code) : res.status(429).json({ error: "Too many active codes" });
    }));
    app.delete(`${base}/agent-codes/:id`, scoped(kind, async (req, res, scope) => {
      (await registry.revokeCode(Number(req.params.id), scope.contributorId)) ? res.json({ ok: true }) : res.status(404).json({ error: "Not found" });
    }));
  }
  app.post("/api/admin/agent-contributors", agentJson, scoped("admin", async (req, res) => {
    const created = await registry.createContributor(req.body?.name);
    created ? res.json(created) : res.status(400).json({ error: "Invalid name" });
  }));
  app.delete("/api/admin/agent-contributors/:id", scoped("admin", async (req, res) => {
    (await registry.revokeContributor(Number(req.params.id))) ? res.json({ ok: true }) : res.status(404).json({ error: "Not found" });
  }));

  // Submit a contact message (public)
  app.post("/api/contact", async (req, res) => {
    const { name, email, message } = req.body;
    if (!name || !email || !message) {
      return res.status(400).json({ error: "Missing required fields" });
    }
    try {
      await db.run(
        "INSERT INTO messages (name, email, message) VALUES (?, ?, ?)",
        [name, email, message]
      );
      res.json({ success: true });
    } catch (error) {
      console.error("Database error:", error);
      res.status(500).json({ error: "Failed to save message" });
    }
  });

  // List all messages (admin, password via X-Admin-Password header)
  app.get("/api/messages", async (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    const messages = await db.all(
      "SELECT * FROM messages ORDER BY created_at DESC"
    );
    res.json(messages);
  });

  // Update a message (admin)
  app.put("/api/messages/:id", async (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    const { name, email, message } = req.body;
    try {
      await db.run(
        "UPDATE messages SET name = ?, email = ?, message = ? WHERE id = ?",
        [name, email, message, req.params.id]
      );
      res.json({ success: true });
    } catch (error) {
      console.error("Database error:", error);
      res.status(500).json({ error: "Failed to update message" });
    }
  });

  // Delete a message (admin)
  app.delete("/api/messages/:id", async (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      await db.run("DELETE FROM messages WHERE id = ?", [req.params.id]);
      res.json({ success: true });
    } catch (error) {
      console.error("Database error:", error);
      res.status(500).json({ error: "Failed to delete message" });
    }
  });

  // Cluster infrastructure status (public, read-only snapshot).
  // NOTE: this endpoint intentionally holds NO cluster credentials. It serves a JSON
  // snapshot that an out-of-band collector can refresh by writing data/cluster-status.json.
  // Falls back to the bundled cluster-status.default.json when no live snapshot exists.
  // Reads an out-of-band snapshot: the collector-written copy under data/ when it
  // exists, otherwise the copy bundled into the image. data/ is the mounted hostPath,
  // so a snapshot can be refreshed without rebuilding or restarting anything.
  // The collector copy wins only while it is actually fresher. A collector run that
  // stops happening used to leave a stale file silently masking a newer snapshot
  // shipped in the image, which is how /api/cluster-status went on serving July data
  // through a deploy that had already corrected it.
  const readSnapshot = (name: string): string | null => {
    const read = (file: string): { body: string; at: number } | null => {
      try {
        if (!fs.existsSync(file)) return null;
        const body = fs.readFileSync(file, "utf-8");
        const stamp = Date.parse(JSON.parse(body)?.updatedAt ?? "");
        return { body, at: Number.isNaN(stamp) ? 0 : stamp };
      } catch (error) {
        console.error(`${name} read error (${path.basename(file)}):`, error);
        return null;
      }
    };
    const live = read(path.join(process.cwd(), "data", `${name}.json`));
    const bundled = read(path.join(process.cwd(), `${name}.default.json`));
    if (live && bundled) return live.at >= bundled.at ? live.body : bundled.body;
    return (live ?? bundled)?.body ?? null;
  };

  app.get("/api/cluster-status", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const body = readSnapshot("cluster-status");
    if (!body) return res.status(404).json({ error: "Cluster status not available" });
    try { res.type("application/json").send(isAdmin(req) ? body : anonymizeClusterStatus(body)); }
    catch { res.status(500).json({ error: "Cluster status not available" }); }
  });

  // Hand-kept hardware inventory (built from the lab's device spreadsheet by
  // tools/build-inventory.py and probed by tools/probe-inventory.py). It covers the
  // machines that have no Prometheus exporter, so the site can show the lab's whole
  // capacity rather than only the monitored subset.
  type InventoryGpu = { model: string; vramGB: number | null; class: string; passthrough: boolean } & Partial<GpuTelemetry> & { migProfileUpdatedAt?: string };
  type Capability = { machineId: string; telemetryId?: string; gpus: { index: string; model: string; migEnabled: boolean; migProfile: string; migProfileUpdatedAt: string }[] };
  let capabilities: Capability[] = [];
  try { capabilities = JSON.parse(readSnapshot("gpu-capabilities") ?? "{}").machines ?? []; }
  catch { console.error("GPU capability metadata unavailable"); }
  exporterCollector.start();
  const gpuTelemetry = new Map<string, GpuTelemetry[]>();
  const telemetryUrl = process.env.GPU_TELEMETRY_URL;
  let refreshingTelemetry = false;
  const refreshGpuTelemetry = async () => {
    if (!telemetryUrl || refreshingTelemetry) return;
    refreshingTelemetry = true;
    try {
      const response = await fetch(telemetryUrl, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error("Telemetry provider unavailable");
      const payload: any = await response.json();
      const rows = Array.isArray(payload.machines) ? payload.machines : [payload];
      for (const row of rows.slice(0, 100)) {
        if (!row || typeof row.id !== "string" || !Array.isArray(row.gpus)) continue;
        const gpus = row.gpus.slice(0, 32).map((g: any) => sanitizeGpuTelemetry(g, row.updatedAt ?? payload.updatedAt)).filter(Boolean) as GpuTelemetry[];
        gpuTelemetry.set(row.id, gpus);
      }
    } catch { console.error("GPU telemetry provider temporarily unavailable"); }
    finally { refreshingTelemetry = false; }
  };
  if (telemetryUrl) {
    void refreshGpuTelemetry();
    const timer = setInterval(() => void refreshGpuTelemetry(), 5000);
    timer.unref();
  }
  type InventoryMachine = {
    id: string; ip: string | null; label: string; owner: string; type: string; os: string | null;
    location: string; group: string; groupName: string;
    cpu: string | null; cpuThreads: number | null; ramGB: number | null;
    gpus: InventoryGpu[]; virtual: boolean; reachable: boolean; ports: number[];
    include: boolean; excludeReason: string | null; countsForCapacity: boolean; edge: boolean;
  };
  type Inventory = {
    updatedAt: string; probedAt: string; source: string;
    totals: Record<string, number>;
    gpuModels: { model: string; count: number; vramGB: number | null; class: string }[];
    machines: InventoryMachine[];
  };
  const loadInventory = (): Inventory | null => {
    const body = readSnapshot("lab-inventory");
    if (!body) return null;
    try {
      const inventory = JSON.parse(body) as Inventory;
      inventory.machines = inventory.machines.map(machine => {
        const capability = capabilities.find(c => c.machineId === machine.id);
        return { ...machine, gpus: machine.gpus.map((gpu, index) => {
          const meta = capability?.gpus.find(g => g.index === String(index) && canonicalGpu(g.model) === canonicalGpu(gpu.model));
          return meta ? { ...gpu, ...meta, util: null, utilAvailable: !meta.migEnabled, utilUnavailableReason: meta.migEnabled ? "mig-enabled" : "not-instrumented" } : gpu;
        }) };
      });
      return inventory;
    } catch (error) {
      console.error("lab-inventory parse error:", error);
      return null;
    }
  };
  // Machines that answer nothing have been physically relocated; they are kept in the
  // file for the next sync but never rendered.
  const shownInventory = (inv: Inventory) => inv.machines.filter((m) => m.include);
  // Hypervisor hosts and VMs are named by platform so visitors can tell CubeCOS
  // from Proxmox. The device list only records this in the private label, and
  // every CubeCOS guest belongs to site-cluster or gpu-cluster.
  const platformOf = (m: InventoryMachine) => {
    if (/^Proxmox Backup/i.test(m.label)) return "PBS";
    if (/^CubeCOS/i.test(m.label) || (m.virtual && /\b(?:site-cluster|gpu-cluster)\b/i.test(m.label))) return "CubeCOS";
    if (/^Proxmox/i.test(m.label) || m.virtual) return "Proxmox";
    return null;
  };
  // Inventory order fixes the public numbering, so names survive restarts and probes.
  // A machine hidden while it is being moved ("moving") or after it was reinstalled
  // with the agent ("replaced") keeps its number reserved, so hiding it does not
  // renumber the machines after it, and the agent host can take the number back.
  const keepsNumber = (m: InventoryMachine) => m.excludeReason === "moving" || m.excludeReason === "replaced";
  const inventoryNames = (inv: Inventory | null) => {
    const namer = publicNamer();
    const next = namer.next;
    const names = new Map<string, string>();
    [...(inv ? inv.machines.filter((m) => m.include || keepsNumber(m)) : [])]
      .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))
      .forEach(m => {
        // Visitors see no platform: guests are VM-n, hypervisor and backup hosts
        // Server-n; other machines keep their GPU-model number.
        const gpu = m.gpus.find(g => g.class !== "display-only");
        const name = m.virtual ? next("VM") : platformOf(m) || !gpu ? next("Server") : next(publicGpuName(gpu.model));
        names.set(m.id, name);
        if (!m.include) namer.reserve(name);
      });
    return { names, next, namer };
  };
  // Visitors get a number and a place only; hardware details that could tell
  // machines apart (CPU, memory size, OS, form factor) stay with the admin view.
  const publicMachine = <T extends { id: string }>(m: T, names: Map<string, string>, admin = false) => {
    if (admin) return m;
    const { cpu, cpuThreads, ramGB, os, type, group, groupName, location, ...rest } = m as any;
    return { ...rest, label: names.get(m.id) ?? m.id, owner: "" } as T;
  };
  // Public cards show a number and a place only. Device-list location codes become
  // one plain place name, whichever tier (exporter or inventory) the card comes from.
  const PLACES: Record<string, string> = {
    "LIB Server Room": "圖書館機房", "LIB Corridor": "圖書館機房", "LIS-SR": "圖書館機房", "Office": "辦公室",
    "ST312": "ST312 研究室", "ST429": "ST429 研究室", "ST430": "ST430 機房",
  };
  const placeName = (location: string | null | undefined) => (location && PLACES[location]) || location || "";
  // Compute GPUs the hardware has, from the device list. Cards use it for the GPU tag
  // and the performance order even when telemetry is down or the card is passed to a VM.
  const gpuSpecOf = (m: InventoryMachine | undefined) =>
    (m?.gpus ?? []).filter(g => g.class !== "display-only" && g.class !== "edge").map(g => g.model);

  // Live reachability for the machines that have no exporter. Without this the page
  // would be a frozen spec sheet; the lab wants it to read as monitoring, so each
  // listed machine is re-probed on a timer and reports real up/down.
  //
  // A plain TCP connect, nothing sent, nothing logged into — the cheapest check that
  // still distinguishes "powered on" from "not answering". ICMP would need a raw
  // socket and root, which this container deliberately does not have.
  const PROBE_INTERVAL_MS = 60_000;
  const PROBE_TIMEOUT_MS = 1_500;
  const PROBE_CONCURRENCY = 16;
  const DEFAULT_PORTS = [22, 80, 443, 3389];
  type Liveness = { online: boolean; checkedAt: string; lastSeen: string | null; latencyMs: number | null };
  const liveness = new Map<string, Liveness>();

  const tcpOpen = (host: string, port: number) =>
    new Promise<boolean>((resolve) => {
      const sock = new net.Socket();
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        sock.destroy();
        resolve(ok);
      };
      sock.setTimeout(PROBE_TIMEOUT_MS);
      sock.once("connect", () => done(true));
      sock.once("timeout", () => done(false));
      sock.once("error", () => done(false));
      sock.connect(port, host);
    });

  const probeHost = async (m: InventoryMachine): Promise<void> => {
    if (!m.ip) return;
    const ports = m.ports?.length ? m.ports : DEFAULT_PORTS;
    const started = Date.now();
    // First port to answer decides it; the rest are abandoned.
    const online = (await Promise.all(ports.map((p) => tcpOpen(m.ip!, p)))).some(Boolean);
    const prev = liveness.get(m.ip);
    liveness.set(m.ip, {
      online,
      checkedAt: new Date().toISOString(),
      lastSeen: online ? new Date().toISOString() : prev?.lastSeen ?? null,
      latencyMs: online ? Date.now() - started : null,
    });
  };

  const sweep = async () => {
    const inv = loadInventory();
    if (!inv) return;
    const targets = inv.machines.filter((m) => m.include && m.ip);
    for (let i = 0; i < targets.length; i += PROBE_CONCURRENCY) {
      await Promise.all(targets.slice(i, i + PROBE_CONCURRENCY).map(probeHost));
    }
  };
  // Kick off immediately so the first page load is not blank, then keep it warm.
  void sweep();
  const sweepTimer = setInterval(() => void sweep(), PROBE_INTERVAL_MS);
  sweepTimer.unref?.();

  const withLiveness = (m: InventoryMachine) => {
    const { ip, ports, ...rest } = m;
    const l = ip ? liveness.get(ip) : undefined;
    const alias = capabilities.find(c => c.machineId === m.id)?.telemetryId;
    const provider = gpuTelemetry.get(m.id) ?? (alias ? gpuTelemetry.get(alias) : undefined);
    const direct = exporterCollector.snapshot(m.id);
    const measurements = [...(direct?.gpus ?? []), ...(provider ?? [])]
      .sort((a, b) => Date.parse(b.sampledAt ?? "") - Date.parse(a.sampledAt ?? ""));
    const monitored = !!direct || measurements.some(gpu => gpu.sampledAt != null);
    const sampledAt = [direct?.sampledAt, ...measurements.map(gpu => gpu.sampledAt)].filter(Boolean).sort().at(-1) ?? null;
    return {
      ...rest,
      gpus: m.gpus.map((gpu, index) => {
        const measurement = measurements?.find(g => g.index === String(index));
        return measurement ? { ...gpu, ...freshGpuTelemetry(measurement) } : gpu;
      }),
      monitored,
      telemetryStatus: direct?.telemetryStatus ?? (measurements.some(gpu => gpu.sampledAt && Date.now() - Date.parse(gpu.sampledAt) < 120_000) ? "healthy" : "awaiting-data"),
      sampledAt, systemSampledAt: direct?.systemSampledAt ?? null,
      cpuPercent: direct?.cpuPercent ?? null, ramUsed: direct?.ramUsed ?? null, ramTotal: direct?.ramTotal ?? null,
      sharedMemory: direct?.sharedMemory ?? null,
      online: direct?.telemetryStatus === "healthy" ? true : l?.online ?? null,
      checkedAt: l?.checkedAt ?? direct?.checkedAt ?? null,
      lastSeen: [l?.lastSeen, direct?.lastSeen].filter(Boolean).sort().at(-1) ?? null,
      latencyMs: l?.latencyMs ?? null,
    };
  };

  app.get("/api/lab-inventory", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const inv = loadInventory();
    if (!inv) return res.status(404).json({ error: "Inventory not available" });
    // Public-safe view: addresses stay server-side, same rule as /api/gpus.
    const { machines, ...rest } = inv;
    const { names } = inventoryNames(inv);
    const admin = isAdmin(req);
    res.json({ ...rest, machines: shownInventory(inv).map(m => ({ ...withLiveness(m), place: placeName(m.location), gpuSpec: gpuSpecOf(m) })).map(m => publicMachine(m, names, admin)) });
  });

  app.get("/api/monitoring/history/:machineId", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const machineId = req.params.machineId;
    const hours = Number(req.query.hours ?? 24);
    if (!/^[-a-zA-Z0-9_]{1,80}$/.test(machineId) || ![1, 6, 24, 168, 720].includes(hours)) return res.status(400).json({ error: "Invalid query" });
    const base = process.env.HISTORY_SERVICE_URL;
    if (!base) return res.status(503).json({ error: "History unavailable" });
    try {
      const url = new URL("/history", base);
      url.searchParams.set("machineId", machineId);
      url.searchParams.set("hours", String(hours));
      const upstream = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!upstream.ok) throw new Error(`History HTTP ${upstream.status}`);
      res.json(await upstream.json());
    } catch { res.status(503).json({ error: "History unavailable" }); }
  });

  // Library GPU fleet live status (public). Queries the lab Prometheus server-side and
  // returns a per-machine / per-GPU snapshot. NO credentials are exposed to the browser;
  // Prometheus itself is not publicly reachable. The Prometheus location comes only from
  // the PROMETHEUS_URL env var (see .env.example) — no internal address is baked in.
  const PROM = process.env.PROMETHEUS_URL;
  let lastPromMetrics: any[][] = [];
  let lastPromCollectedAt: string | null = null;
  app.get("/api/gpus", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!PROM && !exporterCollector.configured && !registry.hasVisible && !thuGa.configured) {
      return res.status(503).json({ error: "GPU monitoring not configured" });
    }
    const promBase: string = PROM;
    const q = async (expr: string) => {
      if (!promBase) return [];
      const r = await fetch(`${promBase}/api/v1/query?query=${encodeURIComponent(expr)}`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`Prometheus HTTP ${r.status}`);
      const j: any = await r.json();
      if (j.status !== "success") throw new Error("Prometheus query failed");
      return (j?.data?.result ?? []) as any[];
    };
    const publicText = (value: unknown) => typeof value === "string" && value.length <= 120 && !/\b(?:\d{1,3}\.){3}\d{1,3}\b|https?:\/\//.test(value) ? value : "";
    const gkey = (m: any) => `${m.instance}|${m.uuid ?? m.index ?? ""}`;
    const pick = (arr: any[], k: string) => {
      const f = arr.find((x) => gkey(x.metric) === k);
      return f ? Number(f.value[1]) : null;
    };
    try {
      let prometheusStatus = PROM ? "healthy" : "not-configured";
      let metrics: any[][];
      try {
        metrics = await Promise.all([
          q("nvidia_smi_gpu_info"), q('up{job="gpu-nodes"}'),
          q("nvidia_smi_utilization_gpu_ratio"), q("timestamp(nvidia_smi_utilization_gpu_ratio)"),
          q("nvidia_smi_last_collect_success"), q("nvidia_smi_command_exit_code"),
          q("nvidia_smi_memory_used_bytes"), q("nvidia_smi_memory_total_bytes"),
          q("nvidia_smi_temperature_gpu"), q("nvidia_smi_power_draw_watts"),
          q("nvidia_smi_power_limit_watts"), q("nvidia_smi_fan_speed_ratio"),
          q('100 - (avg by(instance)(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)'),
          q("node_memory_MemTotal_bytes"), q("node_memory_MemAvailable_bytes"),
        ]);
        lastPromMetrics = metrics;
        lastPromCollectedAt = new Date().toISOString();
      } catch {
        prometheusStatus = "unavailable";
        metrics = lastPromMetrics.length ? lastPromMetrics : Array.from({ length: 15 }, () => []);
      }
      const [
        info, up, util, sampledAt, collectSuccess, commandExitCode,
        memUsed, memTotal, temp, power, powerLimit, fan,
        cpuBusy, ramTotal, ramAvail,
      ] = metrics;

      // node_exporter runs on a different port, so join on IP (strip :port)
      const byIp = (arr: any[]) => {
        const out: Record<string, number> = {};
        arr.forEach((x) => {
          const ip = String(x.metric.instance || "").split(":")[0];
          if (ip) out[ip] = Number(x.value[1]);
        });
        return out;
      };
      const cpuByIp = byIp(cpuBusy);
      const ramTotalByIp = byIp(ramTotal);
      const ramAvailByIp = byIp(ramAvail);

      const upBy: Record<string, number> = {};
      up.forEach((u) => (upBy[u.metric.instance] = Number(u.value[1])));
      const byInstance = (arr: any[]) => {
        const result: Record<string, number> = {};
        arr.forEach((item) => {
          if (item.metric.instance) result[item.metric.instance] = Number(item.value[1]);
        });
        return result;
      };
      const collectSuccessBy = byInstance(collectSuccess);
      const commandExitCodeBy = byInstance(commandExitCode);

      const machines: Record<string, any> = {};
      info.forEach((g) => {
        const m = g.metric;
        const inst = m.instance as string;
        if (!machines[inst]) {
          // Exporter hostname may be a DNS/OS name; instance identifies the
          // network endpoint used by the inventory and node exporter.
          const ip = inst.split(":")[0];
          const ramTotalB = ramTotalByIp[ip];
          const ramAvailB = ramAvailByIp[ip];
          const systemFresh = lastPromCollectedAt && Date.now() - Date.parse(lastPromCollectedAt) < 120_000;
          machines[inst] = {
            instance: inst,
            ip, // stripped before sending to the client, see publicList below
            owner: publicText(m.owner),
            location: publicText(m.location),
            online: (upBy[inst] ?? 0) === 1,
            cpuPercent: systemFresh && cpuByIp[ip] != null ? Math.max(0, Math.min(100, cpuByIp[ip])) : null,
            ramUsed: systemFresh && ramTotalB != null && ramAvailB != null ? ramTotalB - ramAvailB : null,
            ramTotal: ramTotalB ?? null,
            gpus: [],
          };
        }
        const k = gkey(m);
        const sampleTime = pick(sampledAt, k);
        const fresh = sampleTime != null && Date.now() / 1000 - sampleTime < 120
          && machines[inst].online && collectSuccessBy[inst] !== 0;
        machines[inst].gpus.push({
          index: m.index,
          name: publicText(m.name),
          model: publicText(m.gpu),
          driver: publicText(m.driver_version),
          util: fresh ? pick(util, k) : null,
          utilAvailable: true,
          utilUnavailableReason: fresh ? null : "awaiting-data",
          sampledAt: sampleTime != null ? new Date(sampleTime * 1000).toISOString() : null,
          memUsed: fresh ? pick(memUsed, k) : null,
          memTotal: pick(memTotal, k),
          temp: fresh ? pick(temp, k) : null,
          power: fresh ? pick(power, k) : null,
          powerLimit: pick(powerLimit, k),
          fan: fresh ? pick(fan, k) : null,
        });
      });
      // include targets that are down (no gpu_info) so they show as offline
      Object.keys(upBy).forEach((inst) => {
        if (!machines[inst]) {
          machines[inst] = {
            instance: inst,
            ip: inst.split(":")[0],
            owner: "",
            location: "",
            online: upBy[inst] === 1,
            telemetryStatus: collectSuccessBy[inst] === 0 ? "collector-error" : "awaiting-data",
            telemetryCode: commandExitCodeBy[inst] ?? null,
            gpus: [],
          };
        }
      });

      const inv = loadInventory();
      const invByIp = new Map<string, InventoryMachine>();
      inv?.machines.forEach((m) => { if (m.ip) invByIp.set(m.ip, m); });

      // Drop scrape targets that have been relocated: Prometheus still lists them but
      // nothing answers, so they would render as permanently dead cards. A target that
      // is merely between scrapes (reachable, or unknown to the inventory) is kept.
      // A machine the inventory hides (moved, or reinstalled with the agent) is dropped
      // too, so it cannot show next to the agent host that took over its number.
      const relocated = (m: any) => {
        const known = invByIp.get(m.ip);
        if (known && !known.include) return true;
        if (m.gpus.length > 0) return false;
        return known ? !known.reachable : !m.online;
      };
      const dropped = Object.values(machines).filter(relocated).length;

      const list = Object.values(machines)
        .filter((m: any) => !relocated(m))
        .sort((a: any, b: any) => a.instance.localeCompare(b.instance, undefined, { numeric: true }));
      list.forEach((machine: any) => {
        const known = invByIp.get(machine.ip);
        if (!known) return;
        const enriched = withLiveness(known).gpus;
        machine.gpus = machine.gpus.map((gpu: any) => {
          const metadata = enriched[Number(gpu.index)];
          if (!metadata?.migEnabled) return gpu;
          return { ...gpu, migEnabled: true, util: null, utilAvailable: false, utilUnavailableReason: "mig-enabled",
            migProfile: metadata.migProfile, migProfileUpdatedAt: metadata.migProfileUpdatedAt,
            migSlices: metadata.migSlices ?? [],
            ...(metadata.sampledAt ? { sampledAt: metadata.sampledAt, memUsed: metadata.memUsed, memTotal: metadata.memTotal, temp: metadata.temp, power: metadata.power, powerLimit: metadata.powerLimit } : {}) };
        });
      });
      const online = list.filter((m: any) => m.online);
      const gpuCount = online.reduce((n: number, m: any) => n + m.gpus.length, 0);
      const busy = online.reduce(
        (n: number, m: any) =>
          n + m.gpus.filter((g: any) => (g.util ?? 0) >= 0.2).length,
        0
      );
      // Public-safe view: DO NOT expose machine IPs / instances / owners to the browser.
      const { names: publicNames, next: nextPublicName, namer: agentNamer } = inventoryNames(inv);
      const admin = isAdmin(req);
      const publicList = list.map((m: any, i: number) => ({
        id: invByIp.get(m.ip)?.id ?? `gpu-${i + 1}`,
        label: (admin && (invByIp.get(m.ip)?.label || m.owner)) || publicNames.get(invByIp.get(m.ip)?.id ?? "") || nextPublicName(publicGpuName(m.gpus[0]?.model || m.gpus[0]?.name || "GPU")),
        ...(admin ? { location: m.location || "" } : {}),
        place: placeName(invByIp.get(m.ip)?.location ?? m.location),
        virtual: invByIp.get(m.ip)?.virtual ?? false,
        gpuSpec: gpuSpecOf(invByIp.get(m.ip)),
        online: m.online,
        telemetryStatus: prometheusStatus === "unavailable" || collectSuccessBy[m.instance] === 0 ? "collector-error" : m.gpus.some((g: any) => g.util != null) ? "healthy" : "awaiting-data",
        telemetryCode: collectSuccessBy[m.instance] === 0 ? commandExitCodeBy[m.instance] ?? null : m.telemetryCode ?? null,
        cpuPercent: m.cpuPercent,
        systemSampledAt: lastPromCollectedAt,
        ramUsed: m.ramUsed,
        ramTotal: m.ramTotal,
        gpus: m.gpus,
      }));
      // Second tier: machines with no exporter. They are shown from the inventory so
      // the page reflects the lab's whole capacity, clearly marked as not live.
      const liveIps = new Set(list.map((m: any) => m.ip));
      const listedFull = inv
        ? shownInventory(inv)
            .filter((m) => !(m.ip && liveIps.has(m.ip)) && (!m.virtual || exporterCollector.snapshot(m.id)))
            .map(m => ({ ...withLiveness(m), place: placeName(m.location), gpuSpec: gpuSpecOf(m) }))
            .map(machine => machine.virtual ? { ...machine, gpus: [] } : machine)
        : [];
      // Capacity is summed from the full records; visitors get the trimmed ones.
      const listed = listedFull.map(machine => publicMachine(machine, publicNames, admin));

      // Capacity across both tiers. Guest VMs and display-only cards are excluded so a
      // card passed through to a VM is never counted on both the host and the guest.
      const liveCapacity = list.filter((m: any) => m.gpus.length > 0);
      const countable = listedFull.filter((m) => m.countsForCapacity && !m.edge);
      const byModel = new Map<string, { model: string; count: number; vramGB: number | null }>();
      const addModel = (model: string, vramGB: number | null) => {
        const name = canonicalGpu(model);
        const e = byModel.get(name) ?? { model: name, count: 0, vramGB };
        e.count += 1;
        if (e.vramGB == null) e.vramGB = vramGB;
        byModel.set(name, e);
      };
      liveCapacity.forEach((m: any) =>
        m.gpus.forEach((g: any) => addModel(g.model || g.name || "GPU", g.memTotal ? Math.round(g.memTotal / 1024 ** 3) : null))
      );
      // Integrated and display-only chips are not compute, and Jetson modules are
      // tallied separately, so neither belongs in the discrete-GPU total.
      countable.forEach((m) =>
        m.gpus.filter((g) => g.class !== "display-only" && g.class !== "edge").forEach((g) => addModel(g.model, g.vramGB))
      );
      // Hardware capacity is inventory-derived, independent of exporter count,
      // temporary failures and passthrough VM scrape endpoints.
      const gpuModels = (inv?.gpuModels?.length ? inv.gpuModels.map(({ model, count, vramGB }) => ({ model, count, vramGB })) : [...byModel.values()])
        .sort((a, b) => (b.vramGB ?? 0) - (a.vramGB ?? 0) || a.model.localeCompare(b.model));
      // Self-registered hosts are not in the device list: they add their own
      // cards to the totals and appear among the live machines.
      const agentHosts = registry.publicHosts(admin, agentNamer, publicGpuName);
      const agentGpus = agentHosts.flatMap(h => h.gpus);
      for (const g of agentGpus) {
        const name = canonicalGpu(g.model);
        const entry = gpuModels.find(e => canonicalGpu(e.model) === name);
        if (entry) entry.count += 1; else gpuModels.push({ model: name, count: 1, vramGB: g.vramGB });
      }
      gpuModels.sort((a, b) => (b.vramGB ?? 0) - (a.vramGB ?? 0) || a.model.localeCompare(b.model));
      const agentLive = agentGpus.filter(g => g.sampledAt != null);
      // Hardware capacity per public place, for the page's space filter. Same rule as
      // the whole-lab totals: physical machines from the device list (no guest VMs, no
      // edge boards, no display-only chips) plus self-registered hosts.
      const agentCap = registry.capacity();
      const agentThreads = agentCap.reduce((n, c) => n + (c.cpuThreads ?? 0), 0);
      const agentRam = agentCap.reduce((n, c) => n + (c.ramGB ?? 0), 0);
      const agentUnified = agentCap.reduce((n, c) => n + c.unifiedMemoryGB, 0);
      const capacityByPlace = () => {
        const out: Record<string, { machinesTracked: number; gpusTotal: number; vramTotalGB: number; cpuThreadsTotal: number; ramTotalGB: number }> = {};
        const add = (place: string, gpus: { vramGB?: number | null }[], cpuThreads?: number | null, ramGB?: number | null) => {
          const key = place || "其他";
          const e = out[key] ??= { machinesTracked: 0, gpusTotal: 0, vramTotalGB: 0, cpuThreadsTotal: 0, ramTotalGB: 0 };
          e.machinesTracked += 1; e.gpusTotal += gpus.length;
          e.vramTotalGB += gpus.reduce((n, g) => n + (g.vramGB ?? 0), 0);
          e.cpuThreadsTotal += cpuThreads ?? 0; e.ramTotalGB += ramGB ?? 0;
        };
        if (inv) shownInventory(inv).filter(m => m.countsForCapacity && !m.edge && !m.virtual)
          .forEach(m => add(placeName(m.location), m.gpus.filter(g => g.class !== "display-only" && g.class !== "edge"), m.cpuThreads, m.ramGB));
        for (const c of agentCap) {
          add(c.place, c.gpus, c.cpuThreads, c.ramGB);
          if (c.unifiedMemoryGB) { const e = out[c.place || "其他"] as any; e.unifiedMemoryGB = (e.unifiedMemoryGB ?? 0) + c.unifiedMemoryGB; }
        }
        return out;
      };
      const agentVram = agentGpus.reduce((n, g) => n + (g.vramGB ?? 0), 0);
      // Partner-run source: whole batch, counted once on top of the lab's own figures.
      const thuHosts = thuGa.view();
      const thu = thuGa.totals(thuHosts);
      // DGX Spark (GB10) machines from the partner API share the site's own
      // "DGX Spark-N" sequence, after the lab's agent Sparks, in id order.
      const sparkNames = new Map([...thuHosts].sort((a, b) => a.id.localeCompare(b.id))
        .filter(h => h.gpuSpec.some(s => /\bGB10\b/i.test(s)))
        .map(h => [h.id, nextPublicName("DGX Spark")] as const));
      const thuPublic = admin ? thuHosts : thuHosts.map(({ cpuThreads, ramGB, ...h }) => ({ ...h, label: sparkNames.get(h.id) ?? h.label }));
      const places = capacityByPlace() as Record<string, Record<string, number>>;
      for (const [place, e] of Object.entries(thu.byPlace)) {
        const into = places[place] ??= { machinesTracked: 0, gpusTotal: 0, vramTotalGB: 0, cpuThreadsTotal: 0, ramTotalGB: 0 };
        for (const [k, v] of Object.entries(e)) into[k] = (into[k] ?? 0) + v;
      }
      const sum = (ns: (number | null | undefined)[]) => ns.reduce((t: number, n) => t + (n ?? 0), 0);
      const monitoredInventory = listed.filter(m => m.monitored);
      const listedGpuOnline = listed.filter(m => m.online && !m.edge).flatMap(m => m.gpus.filter(g => g.class !== "display-only" && g.sampledAt && Date.now() - Date.parse(g.sampledAt) < 120_000));

      res.json({
        updatedAt: new Date().toISOString(),
        source: inv ? "prometheus+exporters+inventory" : "prometheus",
        prometheusStatus,
        summary: {
          machinesTotal: list.length + monitoredInventory.length + agentHosts.length + thuHosts.length,
          machinesOnline: online.length + monitoredInventory.filter(m => m.telemetryStatus === "healthy").length + agentHosts.filter(h => h.telemetryStatus === "healthy").length + thuHosts.filter(h => h.telemetryStatus === "healthy" && h.online).length,
          gpusOnline: gpuCount + listedGpuOnline.length + agentLive.length + thu.gpusOnline,
          gpusBusy: busy + listedGpuOnline.filter(g => (g.util ?? 0) >= .2).length + agentLive.filter(g => (g.util ?? 0) >= .2).length + thu.gpusBusy,
          // Whole-lab figures spanning the live and the listed tier.
          machinesTracked: (inv?.totals?.machines ?? liveCapacity.length + countable.length) + agentHosts.length + thu.machinesTracked,
          gpusTotal: (inv?.totals?.gpus ?? gpuModels.reduce((n, e) => n + e.count, 0) - agentGpus.length) + agentGpus.length + thu.gpusTotal,
          vramTotalGB: (inv?.totals?.vramGB ?? gpuModels.reduce((n, e) => n + e.count * (e.vramGB ?? 0), 0) - agentVram) + agentVram + thu.vramTotalGB,
          cpuThreadsTotal:
            (inv?.totals?.cpuThreads ?? sum(liveCapacity.map((m: any) => invByIp.get(m.ip)?.cpuThreads)) +
            sum(countable.map((m) => m.cpuThreads))) + thu.cpuThreadsTotal + agentThreads,
          ramTotalGB:
            (inv?.totals?.ramGB ?? sum(liveCapacity.map((m: any) => invByIp.get(m.ip)?.ramGB)) +
            sum(countable.map((m) => m.ramGB))) + thu.ramTotalGB + agentRam,
          unifiedMemoryGB: thu.unifiedMemoryGB + agentUnified,
          edgeDevices: listed.filter((m) => m.edge).length,
          // Running state across both tiers, which is what the page is asked to show.
          hostsUp: online.length + listed.filter((m) => m.online === true).length + agentHosts.filter(h => h.online).length + thu.hostsUp,
          hostsTotal: list.length + listed.length + agentHosts.length + thu.hostsTotal,
          probedAt: listed.find((m) => m.checkedAt)?.checkedAt ?? null,
          relocatedHidden: inv ? inv.machines.filter((m) => !m.include).length : dropped,
          byPlace: places,
        },
        gpuModels: [...gpuModels, ...thu.gpuModels],
        machines: [...publicList, ...agentHosts, ...thuPublic],
        inventory: inv ? { updatedAt: inv.updatedAt, probedAt: inv.probedAt, machines: listed } : null,
      });
    } catch (error) {
      console.error("gpus query error:", error);
      res.status(502).json({ error: "GPU monitoring temporarily unavailable" });
    }
  });

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use("/video", express.static(path.join(distPath, "video"), { maxAge: "30d", immutable: true, fallthrough: false }));
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
