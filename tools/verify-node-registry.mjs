// End-to-end check of self-registering GPU hosts with fake machines:
// real server.ts (temporary SQLite), real agent/hpclab_agent.py, and
// tools/fake-nvidia-smi.py standing in for the driver. No network beyond 127.0.0.1.
//
//   node tools/verify-node-registry.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const PY = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
const work = await mkdtemp(path.join(os.tmpdir(), 'hpclab-node-registry-'));
const ADMIN = 'synthetic-admin';
const port = await new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const api = `http://127.0.0.1:${port}`;
// Node's fetch reuses keep-alive sockets the server may just have closed after
// a long agent call; retry once so that race does not look like a server fault.
const rawFetch = globalThis.fetch;
const fetch = async (url, init) => { try { return await rawFetch(url, init); } catch { await new Promise(r => setTimeout(r, 300)); return rawFetch(url, init); } };
await writeFile(path.join(work, 'lab-inventory.default.json'), JSON.stringify({ updatedAt: '2026-12-20', probedAt: '2026-12-20', source: 'synthetic',
  totals: { machines: 1, gpus: 1, vramGB: 24, cpuThreads: 32, ramGB: 64 }, gpuModels: [{ model: 'RTX 4090', count: 1, vramGB: 24 }],
  machines: [{ id: 'inv-01', ip: null, ports: [], label: 'inventory machine', include: true, reachable: true, virtual: false,
    countsForCapacity: true, edge: false, cpuThreads: 32, ramGB: 64, location: 'Office', gpus: [{ model: 'RTX 4090', vramGB: 24, class: 'consumer', passthrough: false }] }] }));

let server;
const startServer = async () => {
  server = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), path.join(root, 'server.ts')], {
    cwd: work, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), ADMIN_PASSWORD: ADMIN, PROMETHEUS_URL: '', GPU_TELEMETRY_URL: '' } });
  server.stderr.on('data', d => { if (process.env.VERBOSE) process.stderr.write(d); });
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(api + '/agent/install.sh')).ok) return; } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server did not start');
};
const stopServer = () => new Promise(resolve => { server.once('exit', resolve); server.kill(); });

const adminFetch = (route, method = 'GET', body) => fetch(api + route, { method,
  headers: { 'X-Admin-Password': ADMIN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const nodes = async () => (await (await adminFetch('/api/admin/agent-nodes')).json()).nodes;
const gpus = async () => { const r = await fetch(api + '/api/gpus'); return r.ok ? r.json() : { status: r.status, machines: [] }; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// One fake host = its own config, state dir and nvidia-smi mode file.
const host = async (name) => {
  const dir = path.join(work, name); await mkdir(dir, { recursive: true });
  const modeFile = path.join(dir, 'mode'); await writeFile(modeFile, 'ok');
  const env = { ...process.env, HPCLAB_AGENT_CONFIG: path.join(dir, 'config.json'), STATE_DIRECTORY: path.join(dir, 'state'),
    HPCLAB_NVIDIA_SMI: `${PY} ${path.join(root, 'tools', 'fake-nvidia-smi.py')}`, FAKE_SMI_MODE_FILE: modeFile, PYTHONIOENCODING: 'utf-8' };
  const agent = (...args) => spawnSync(PY, ['-B', path.join(root, 'agent', 'hpclab_agent.py'), ...args], { env, encoding: 'utf8', timeout: 60_000 });
  return { dir, env, agent, mode: m => writeFile(modeFile, m), config: () => JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8')) };
};

let failures = 0, passed = 0;
const check = async (title, fn) => {
  try { await fn(); passed++; console.log(`ok   ${title}`); }
  catch (error) { failures++; console.log(`FAIL ${title}\n     ${error.message.split('\n').slice(0, 6).join('\n     ')}`); }
};
// The agent refuses to report twice inside 2 s; tests space their calls.
const once = async (h) => { await sleep(2100); return h.agent('once'); };

try {
  await startServer();
  let code;

  await check('installer is served with the agent checksum filled in', async () => {
    const script = await (await fetch(api + '/agent/install.sh')).text();
    const agent = await readFile(path.join(root, 'agent', 'hpclab_agent.py'));
    assert.match(script, new RegExp(`AGENT_SHA256="${createHash('sha256').update(agent).digest('hex')}"`));
    assert.equal((await fetch(api + '/agent/hpclab_agent.py')).status, 200);
  });

  await check('Windows installer is served with the same checksum, ASCII only', async () => {
    const r = await fetch(api + '/agent/install.ps1');
    assert.match(r.headers.get('content-type') ?? '', /charset=utf-8/);
    const script = await r.text();
    const agent = await readFile(path.join(root, 'agent', 'hpclab_agent.py'));
    assert.match(script, new RegExp(`AgentSha256 = "${createHash('sha256').update(agent).digest('hex')}"`));
    assert.ok(/^[\x00-\x7f]*$/.test(script), 'install.ps1 must stay ASCII for PowerShell 5.1');
  });

  await check('a DGX Spark (GB10) shows unified memory, not 0 GB VRAM', async () => {
    const r0 = await (await adminFetch('/api/admin/agent-codes', 'POST', { label: 'spark', days: 1, uses: 1, autoApprove: true })).json();
    const h = await host('spark'); await h.mode('gb10');
    const r = h.agent('enroll', '--server', api, '--code', r0.code, '--name', 'Spark-test', '--place', '館長室');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(h.agent('once').status, 0);
    const d = await gpus();
    const m = d.machines.find(x => x.place === '館長室');
    assert.equal(m.gpus[0].memoryType, 'unified'); assert.equal(m.gpus[0].vramGB, null);
    assert.ok(m.gpus[0].unifiedMemoryGB > 0); assert.equal(m.gpus[0].util, 0.96);
    assert.ok(d.summary.unifiedMemoryGB >= m.gpus[0].unifiedMemoryGB);
    assert.equal(d.summary.byPlace['館長室'].unifiedMemoryGB, m.gpus[0].unifiedMemoryGB);
    assert.ok(d.summary.byPlace['館長室'].cpuThreadsTotal > 0);
    const node = (await nodes()).find(n => n.name === 'Spark-test');
    assert.equal((await adminFetch(`/api/admin/agent-nodes/${node.id}`, 'DELETE')).status, 200);
  });

  await check('enrolment codes never start with "-" (a command line would read it as an option)', async () => {
    for (let i = 0; i < 200; i++) {
      const r = await (await adminFetch('/api/admin/agent-codes', 'POST', { label: 'dash', days: 1, uses: 1 })).json();
      assert.ok(r.code && !r.code.startsWith('-'), r.code);
      assert.equal((await adminFetch(`/api/admin/agent-codes/${(await (await adminFetch('/api/admin/agent-nodes')).json()).codes.find(c => c.label === 'dash' && c.active).id}`, 'DELETE')).status, 200);
    }
  });

  await check('agent reads CPU and memory on this OS', async () => {
    const h = await host('facts');
    const r = h.agent('collect');
    assert.equal(r.status, 0, r.stderr);
    const sys = JSON.parse(r.stdout).system;
    assert.ok(sys.cpuPercent >= 0 && sys.cpuPercent <= 100, JSON.stringify(sys));
    assert.ok(sys.memTotal > 0 && sys.memAvailable > 0, JSON.stringify(sys));
  });

  await check('admin endpoints refuse visitors', async () => {
    assert.equal((await fetch(api + '/api/admin/agent-nodes')).status, 401);
    assert.equal((await fetch(api + '/api/admin/agent-codes', { method: 'POST' })).status, 401);
  });

  await check('admin creates an enrolment code', async () => {
    const r = await (await adminFetch('/api/admin/agent-codes', 'POST', { label: 'test', days: 1, uses: 2 })).json();
    assert.ok(r.code && r.code.length >= 12); code = r.code;
  });

  await check('a code with no day limit never expires but still runs out of uses', async () => {
    const r = await (await adminFetch('/api/admin/agent-codes', 'POST', { label: 'forever', days: 0, uses: 1 })).json();
    assert.ok(r.expiresAt.startsWith('9999'), r.expiresAt);
    const listed = (await (await adminFetch('/api/admin/agent-nodes')).json()).codes.find(c => c.label === 'forever');
    assert.equal(listed.active, true);
    const ok = await fetch(api + '/api/agent/enroll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: r.code, name: 'forever-1' }) });
    assert.equal(ok.status, 200);
    const again = await fetch(api + '/api/agent/enroll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: r.code, name: 'forever-2' }) });
    assert.equal(again.status, 401);
    const node = (await (await adminFetch('/api/admin/agent-nodes')).json()).nodes.find(n => n.name === 'forever-1');
    assert.equal((await adminFetch(`/api/admin/agent-nodes/${node.id}`, 'DELETE')).status, 200);
  });

  const a = await host('host-a');
  await check('wrong code is refused and nothing is written', async () => {
    const r = a.agent('enroll', '--server', api, '--code', 'not-a-real-code', '--name', 'Office-1');
    assert.equal(r.status, 4, r.stdout + r.stderr);
    assert.equal(existsSync(path.join(a.dir, 'config.json')), false);
  });

  await check('a fake host enrols and waits as pending', async () => {
    const r = a.agent('enroll', '--server', api, '--code', code, '--name', '教安組-1');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const list = await nodes();
    assert.equal(list.length, 1); assert.equal(list[0].status, 'pending'); assert.equal(list[0].name, '教安組-1');
    assert.equal(list[0].gpus[0].model, 'NVIDIA GeForce RTX 4090');
  });

  await check('pending host reports but stays off the public page', async () => {
    const r = await once(a);
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /pending/);
    const data = await gpus();
    assert.equal((data.machines ?? []).some(m => m.agent), false);
    const n = (await nodes())[0];
    assert.equal(n.online, true); assert.equal(n.gpus[0].util, 0.61);
  });

  let id;
  await check('approved host appears on /gpus with a GPU number, not its name', async () => {
    id = (await nodes())[0].id;
    assert.equal((await adminFetch(`/api/admin/agent-nodes/${id}`, 'PATCH', { status: 'approved', place: '教安組' })).status, 200);
    await once(a);
    const data = await gpus();
    const m = data.machines.find(x => x.id === id);
    assert.ok(m, 'host missing from /api/gpus');
    assert.equal(m.label, '4090-2'); // inventory already holds 4090-1
    assert.equal(m.place, '教安組'); assert.equal(m.telemetryStatus, 'healthy');
    assert.equal(m.gpus[0].util, 0.61); assert.equal(m.gpus[0].memTotal, 24564 * 1024 * 1024);
    const text = JSON.stringify(data);
    for (const secret of ['教安組-1', 'GPU-aaaa', 'hostname', os.hostname()]) assert.equal(text.includes(secret), false, `public JSON leaks ${secret}`);
    assert.equal(data.summary.gpusTotal, 2); assert.equal(data.summary.machinesTracked, 2);
  });

  await check('admin sees the real name on /api/gpus', async () => {
    const data = await (await fetch(api + '/api/gpus', { headers: { 'X-Admin-Password': ADMIN } })).json();
    assert.equal(data.machines.find(x => x.id === id).label, '教安組-1');
  });

  await check('driver upgraded without reboot: card kept, marked, CPU still reported', async () => {
    await a.mode('mismatch');
    const r = await once(a);
    assert.equal(r.status, 0, r.stdout); assert.match(r.stdout, /driver-mismatch/);
    const m = (await gpus()).machines.find(x => x.id === id);
    assert.equal(m.telemetryStatus, 'driver-mismatch'); assert.equal(m.online, true);
    assert.equal(m.gpus.length, 1); assert.equal(m.gpus[0].model, 'NVIDIA GeForce RTX 4090'); assert.equal(m.gpus[0].util, null);
    assert.equal(m.gpus[0].utilUnavailableReason, 'driver-mismatch');
    assert.match(a.agent('status').stdout, /reboot to fix/);
  });

  await check('after reboot it recovers by itself', async () => {
    await a.mode('ok');
    await once(a);
    const m = (await gpus()).machines.find(x => x.id === id);
    assert.equal(m.telemetryStatus, 'healthy'); assert.equal(m.gpus[0].util, 0.61);
  });

  await check('hung nvidia-smi is cut off within the timeout', async () => {
    await a.mode('timeout');
    const t0 = Date.now(); const r = await once(a); const took = Date.now() - t0 - 2100;
    assert.match(r.stdout, /timeout/); assert.ok(took < 12_000, `took ${took} ms`);
    const m = (await gpus()).machines.find(x => x.id === id);
    assert.equal(m.telemetryStatus, 'gpu-error'); assert.equal(m.gpus.length, 1);
  });

  await check('driver not loaded and nvidia-smi missing are told apart', async () => {
    await a.mode('unavailable');
    assert.match((await once(a)).stdout, /driver-unavailable/);
    const env = { ...a.env, HPCLAB_NVIDIA_SMI: path.join(work, 'does-not-exist') };
    await sleep(2100);
    const r = spawnSync(PY, ['-B', path.join(root, 'agent', 'hpclab_agent.py'), 'once'], { env, encoding: 'utf8' });
    assert.match(r.stdout, /no-driver/);
  });

  await check('an old driver that rejects power fields falls back to the basic query', async () => {
    await a.mode('oldfield');
    const r = await once(a);
    assert.match(r.stdout, /GPU: ok/);
    const g = (await gpus()).machines.find(x => x.id === id).gpus[0];
    assert.equal(g.util, 0.61); assert.equal(g.power, null);
  });

  await check('adding a card updates the hardware without touching any config', async () => {
    await a.mode('two');
    await once(a);
    const data = await gpus();
    const m = data.machines.find(x => x.id === id);
    assert.equal(m.gpus.length, 2); assert.equal(m.gpus[1].model, 'NVIDIA GeForce RTX 5090');
    assert.equal(m.gpus[1].power, null); // "[Not Supported]" is not zero
    assert.equal(data.summary.gpusTotal, 3);
  });

  await check('a broken reading never erases the known cards', async () => {
    await a.mode('garbage');
    const r = await once(a);
    assert.match(r.stdout, /GPU: error/); assert.equal(r.stdout.includes('192.0.2.75'), false);
    const m = (await gpus()).machines.find(x => x.id === id);
    assert.equal(m.gpus.length, 2); assert.equal(m.telemetryStatus, 'gpu-error');
    await a.mode('two');
  });

  await check('reports faster than every 2 s are refused', async () => {
    await once(a);
    const r = a.agent('once');
    assert.match(r.stdout, /HTTP 429/);
  });

  await check('bad input is rejected, names are cleaned', async () => {
    const post = (route, body, auth) => fetch(api + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) }, body });
    assert.equal((await post('/api/agent/report', '{"v":1}')).status, 401);
    assert.equal((await post('/api/agent/report', '{"v":1}', 'Bearer hpn_' + 'x'.repeat(43))).status, 401);
    const token = a.config().token;
    await sleep(2100);
    assert.equal((await post('/api/agent/report', '{"v":99}', 'Bearer ' + token)).status, 400);
    assert.equal((await post('/api/agent/enroll', JSON.stringify({ code, name: 'see 192.0.2.78' }))).status, 400);
    assert.equal((await post('/api/agent/enroll', JSON.stringify({ code, name: '' }))).status, 400);
    assert.equal((await post('/api/agent/enroll', '{"code":5}')).status, 400);
  });

  await check('a code stops working once its uses are spent', async () => {
    const b = await host('host-b');
    assert.equal(b.agent('enroll', '--server', api, '--code', code, '--name', '<b>Lab</b>').status, 0);
    const c = await host('host-c');
    assert.equal(c.agent('enroll', '--server', api, '--code', code, '--name', 'third').status, 4);
    const names = (await nodes()).map(n => n.name);
    assert.ok(names.includes('b Lab /b') || names.some(n => !/[<>]/.test(n) && n.includes('Lab')), names.join());
  });

  await check('hidden hosts leave the public page, keep reporting', async () => {
    assert.equal((await adminFetch(`/api/admin/agent-nodes/${id}`, 'PATCH', { status: 'hidden' })).status, 200);
    assert.equal((await once(a)).status, 0);
    assert.equal((await gpus()).machines?.some(x => x.id === id) ?? false, false);
    await adminFetch(`/api/admin/agent-nodes/${id}`, 'PATCH', { status: 'approved' });
  });

  await check('approval, names and hardware survive a website restart', async () => {
    await stopServer(); await startServer();
    const m = (await gpus()).machines.find(x => x.id === id);
    assert.ok(m); assert.equal(m.gpus.length, 2); assert.equal(m.online, false); assert.equal(m.telemetryStatus, 'awaiting-data');
    assert.equal((await once(a)).status, 0);
    assert.equal((await gpus()).machines.find(x => x.id === id).online, true);
  });

  await check('the service loop rides out a website outage and resumes', async () => {
    const loop = spawn(PY, ['-B', path.join(root, 'agent', 'hpclab_agent.py'), 'run'], { env: a.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; loop.stdout.on('data', d => out += d);
    await sleep(7000);
    await stopServer();
    await sleep(8000);
    assert.equal(loop.exitCode, null, 'agent exited while the website was down');
    assert.match(out, /unreachable/);
    await startServer();
    let back = false;
    for (let i = 0; i < 40 && !back; i++) { await sleep(1000); back = !!(await gpus()).machines?.find(x => x.id === id)?.online; }
    loop.kill();
    assert.ok(back, 'agent did not resume reporting:\n' + out);
  });

  await check('revoking a token cuts the host off at once', async () => {
    assert.equal((await adminFetch(`/api/admin/agent-nodes/${id}/revoke`, 'POST')).status, 200);
    const r = await once(a);
    assert.equal(r.status, 4); assert.match(r.stdout, /HTTP 401/);
    assert.equal((await gpus()).machines?.some(x => x.id === id) ?? false, false);
  });

  await check('a disabled code cannot enrol', async () => {
    const fresh = await (await adminFetch('/api/admin/agent-codes', 'POST', { label: 'x', days: 1, uses: 5 })).json();
    const list = (await (await adminFetch('/api/admin/agent-nodes')).json()).codes;
    assert.equal((await adminFetch(`/api/admin/agent-codes/${list[0].id}`, 'DELETE')).status, 200);
    const d = await host('host-d');
    assert.equal(d.agent('enroll', '--server', api, '--code', fresh.code, '--name', 'late').status, 4);
  });

  await check('a host can remove itself, and only itself', async () => {
    const f = await host('host-f');
    const fresh = await (await adminFetch('/api/admin/agent-codes', 'POST', { label: 'f', days: 1, uses: 1 })).json();
    assert.equal(f.agent('enroll', '--server', api, '--code', fresh.code, '--name', 'self-remove').status, 0);
    const before = (await nodes()).length;
    const r = f.agent('deregister');
    assert.equal(r.status, 0, r.stdout);
    const after = await nodes();
    assert.equal(after.length, before - 1); assert.equal(after.some(n => n.name === 'self-remove'), false);
  });

  // ---- contributor keys ------------------------------------------------------
  let key, cNode, cCodeId;
  const cFetch = (route, method = 'GET', body, k = key) => fetch(api + route, { method,
    headers: { 'X-Contributor-Key': k, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const g = await host('host-g');

  await check('admin creates a contributor key; visitors and wrong keys are refused', async () => {
    const r = await (await adminFetch('/api/admin/agent-contributors', 'POST', { name: '協作者A' })).json();
    assert.match(r.key, /^hpc_/); key = r.key;
    assert.equal((await fetch(api + '/api/contributor/agent-nodes')).status, 401);
    assert.equal((await cFetch('/api/contributor/agent-nodes', 'GET', undefined, 'hpc_' + 'x'.repeat(32))).status, 401);
    const me = await (await cFetch('/api/contributor/agent-nodes')).json();
    assert.equal(me.me, '協作者A'); assert.equal(me.nodes.length, 0, 'contributor must not see admin hosts');
    assert.equal(me.contributors, undefined);
  });

  await check('a contributor host is public the moment it reports, no approval', async () => {
    const c = await (await cFetch('/api/contributor/agent-codes', 'POST', { label: '教安組', days: 7, uses: 3 })).json();
    assert.equal(c.autoApprove, true);
    const r = g.agent('enroll', '--server', api, '--code', c.code, '--name', '教安組-A', '--place', '教安組');
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /now shown/);
    assert.equal((await once(g)).status, 0);
    const list = (await (await cFetch('/api/contributor/agent-nodes')).json()).nodes;
    assert.equal(list.length, 1); assert.equal(list[0].status, 'approved'); cNode = list[0].id;
    const m = (await gpus()).machines.find(x => x.id === cNode);
    assert.ok(m, 'contributor host missing from /gpus'); assert.equal(m.place, '教安組'); assert.equal(m.telemetryStatus, 'healthy');
    assert.equal(JSON.stringify(await gpus()).includes('教安組-A'), false);
    cCodeId = (await (await cFetch('/api/contributor/agent-nodes')).json()).codes[0].id;
  });

  await check('a contributor manages only their own hosts and codes', async () => {
    assert.equal((await cFetch(`/api/contributor/agent-nodes/${id}`, 'PATCH', { name: 'hijack' })).status, 404);
    assert.equal((await cFetch(`/api/contributor/agent-nodes/${id}`, 'DELETE')).status, 404);
    assert.equal((await cFetch(`/api/contributor/agent-nodes/${id}/revoke`, 'POST')).status, 404);
    const adminCode = (await (await adminFetch('/api/admin/agent-nodes')).json()).codes.find(c => !c.owner);
    assert.equal((await cFetch(`/api/contributor/agent-codes/${adminCode.id}`, 'DELETE')).status, 404);
    // The contributor key opens nothing under /api/admin or elsewhere.
    assert.equal((await cFetch('/api/admin/agent-nodes')).status, 401);
    assert.equal((await cFetch('/api/admin/agent-contributors', 'POST', { name: 'x' })).status, 401);
    assert.equal((await cFetch('/api/messages')).status, 401);
    assert.equal((await cFetch(`/api/contributor/agent-nodes/${cNode}`, 'PATCH', { name: '教安組-B', status: 'hidden' })).status, 200);
    assert.equal((await gpus()).machines?.some(x => x.id === cNode) ?? false, false);
    assert.equal((await cFetch(`/api/contributor/agent-nodes/${cNode}`, 'PATCH', { status: 'approved' })).status, 200);
    assert.ok((await gpus()).machines.some(x => x.id === cNode));
  });

  await check('admin sees who installed each host', async () => {
    const data = await (await adminFetch('/api/admin/agent-nodes')).json();
    const n = data.nodes.find(x => x.id === cNode);
    const c = data.contributors.find(x => x.name === '協作者A');
    assert.equal(n.contributorId, c.id); assert.equal(c.nodes, 1);
    assert.equal(data.codes.find(x => x.id === cCodeId).owner, '協作者A');
  });

  await check('a contributor can keep at most 10 active codes', async () => {
    const results = [];
    for (let i = 0; i < 10; i++) results.push((await cFetch('/api/contributor/agent-codes', 'POST', { label: 'n' + i })).status);
    assert.deepEqual(results.slice(0, 9), Array(9).fill(200)); assert.equal(results[9], 429);
    const list = (await (await cFetch('/api/contributor/agent-nodes')).json()).codes;
    for (const c of list.filter(c => c.active && c.id !== cCodeId)) await cFetch(`/api/contributor/agent-codes/${c.id}`, 'DELETE');
  });

  await check('a contributor deletes their own host', async () => {
    const h = await host('host-h');
    const c = await (await cFetch('/api/contributor/agent-codes', 'POST', { label: 'del' })).json();
    assert.equal(h.agent('enroll', '--server', api, '--code', c.code, '--name', 'temp').status, 0);
    const temp = (await (await cFetch('/api/contributor/agent-nodes')).json()).nodes.find(n => n.name === 'temp');
    assert.equal((await cFetch(`/api/contributor/agent-nodes/${temp.id}`, 'DELETE')).status, 200);
    assert.equal((await once(h)).status, 4); // its token no longer works
  });

  await check('disabling a contributor stops the key and its codes, hosts keep reporting', async () => {
    const spare = await (await cFetch('/api/contributor/agent-codes', 'POST', { label: 'spare' })).json();
    const cid = (await (await adminFetch('/api/admin/agent-nodes')).json()).contributors.find(x => x.name === '協作者A').id;
    assert.equal((await adminFetch(`/api/admin/agent-contributors/${cid}`, 'DELETE')).status, 200);
    assert.equal((await cFetch('/api/contributor/agent-nodes')).status, 401);
    const late = await host('host-i');
    assert.equal(late.agent('enroll', '--server', api, '--code', spare.code, '--name', 'late').status, 4);
    assert.equal((await once(g)).status, 0);
    assert.ok((await gpus()).machines.some(x => x.id === cNode));
  });

  await check('guessing contributor keys is throttled', async () => {
    let last = 0;
    for (let i = 0; i < 25; i++) last = (await cFetch('/api/contributor/agent-nodes', 'GET', undefined, 'hpc_' + String(i).padStart(30, 'y'))).status;
    assert.equal(last, 429);
  });

  await check('a second replica on the same database follows approvals, deletions and revocations', async () => {
    const port2 = await new Promise(resolve => { const s2 = net.createServer().listen(0, '127.0.0.1', () => { const p = s2.address().port; s2.close(() => resolve(p)); }); });
    const api2 = `http://127.0.0.1:${port2}`;
    const twin = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), path.join(root, 'server.ts')], {
      cwd: work, stdio: 'ignore', env: { ...process.env, NODE_ENV: 'production', PORT: String(port2), ADMIN_PASSWORD: ADMIN, PROMETHEUS_URL: '', GPU_TELEMETRY_URL: '' } });
    try {
      for (let i = 0; i < 150; i++) { try { if ((await fetch(api2 + '/agent/install.sh')).ok) break; } catch { /* starting */ } await sleep(200); }
      const j = await host('host-j');
      const c = await (await adminFetch('/api/admin/agent-codes', 'POST', { label: 'twin', uses: 1 })).json();
      assert.equal(j.agent('enroll', '--server', api, '--code', c.code, '--name', 'twin-host').status, 0);
      const jid = (await nodes()).find(n => n.name === 'twin-host').id;
      await adminFetch(`/api/admin/agent-nodes/${jid}`, 'PATCH', { status: 'approved' });
      const viaTwin = (...args) => spawnSync(PY, ['-B', path.join(root, 'agent', 'hpclab_agent.py'), ...args], { env: j.env, encoding: 'utf8' });
      // point the host at the twin replica
      const cfgPath = path.join(j.dir, 'config.json');
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')); cfg.server = api2; await writeFile(cfgPath, JSON.stringify(cfg));
      await sleep(4000);
      assert.equal(viaTwin('once').status, 0);
      const seen = (await (await fetch(api2 + '/api/gpus')).json()).machines.find(x => x.id === jid);
      assert.ok(seen, 'twin replica did not pick up the approval');
      await adminFetch(`/api/admin/agent-nodes/${jid}/revoke`, 'POST');
      await sleep(4000);
      const r = viaTwin('once');
      assert.equal(r.status, 4, 'revoked token still accepted by the twin: ' + r.stdout);
      assert.equal((await (await fetch(api2 + '/api/gpus')).json()).machines?.some(x => x.id === jid) ?? false, false);
    } finally { twin.kill(); }
  });

  await check('agent refuses a plain-http server that is not local', async () => {
    const e = await host('host-e');
    const r = e.agent('enroll', '--server', 'http://example.org', '--code', 'x', '--name', 'y');
    assert.notEqual(r.status, 0); assert.match(r.stdout + r.stderr, /https/);
  });
} finally {
  if (server && server.exitCode == null) await stopServer();
  await rm(work, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
