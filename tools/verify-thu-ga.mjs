// End-to-end check of the 總務處 (thu-ga) source: real server.ts against a fake
// partner API on 127.0.0.1. Covers merging, totals, expiry, outages, bad data and
// that the key never reaches the browser or the log.
//
//   node tools/verify-thu-ga.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const work = await mkdtemp(path.join(os.tmpdir(), 'hpclab-thu-ga-'));
const KEY = 'synthetic-thu-ga-key-0123456789';
const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Inventory: one lab machine in ST430 so totals can be checked as "lab + partner".
await writeFile(path.join(work, 'lab-inventory.default.json'), JSON.stringify({ updatedAt: '2026-12-20', probedAt: '2026-12-20', source: 'synthetic',
  totals: { machines: 1, gpus: 1, vramGB: 24, cpuThreads: 32, ramGB: 64 }, gpuModels: [{ model: 'RTX 4090', count: 1, vramGB: 24 }],
  machines: [{ id: 'inv-01', ip: null, ports: [], label: 'inventory machine', include: true, reachable: true, virtual: false,
    countsForCapacity: true, edge: false, cpuThreads: 32, ramGB: 64, location: 'ST430', gpus: [{ model: 'RTX 4090', vramGB: 24, class: 'consumer', passthrough: false }] }] }));

// Fake partner API. mode: ok | down | redirect | wrong-source | expired
let mode = 'ok', hits = 0, lastAuth = '';
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const spark = n => ({ id: `thu-ga-spark-0${n}`, label: `Spark-0${n}`, place: '總務處', virtual: false, gpuSpec: ['NVIDIA GB10'], cpuThreads: 20, ramGB: 128,
  online: true, telemetryStatus: 'healthy', systemSampledAt: iso(), cpuPercent: 50, ramTotal: 130661068800, ramUsed: 7e10,
  gpus: [{ index: '0', name: 'NVIDIA GB10', model: 'NVIDIA GB10', memoryType: 'unified', vramGB: null, unifiedMemoryGB: 128, sampledAt: iso(),
    utilAvailable: true, util: n === 1 ? 0.9 : 0.05, busy: n === 1, memoryHeld: null, memTotal: null, memUsed: null, temp: 60, power: 40 }] });
const snapshot = () => ({ source: mode === 'wrong-source' ? 'other' : 'thu-ga', schemaVersion: 1, updatedAt: iso(), expiresAt: iso(mode === 'expired' ? -1000 : 1500),
  summary: { machinesTracked: 999 }, gpuModels: [], inventory: { machines: [] },
  machines: [spark(1), spark(2), spark(3), spark(4),
    { id: 'thu-ga-win-01', label: 'Win-01', place: '總務處', gpuSpec: ['RTX 4070'], cpuThreads: 20, ramGB: 64, online: true, telemetryStatus: 'healthy',
      systemSampledAt: iso(), cpuPercent: 42, ramTotal: 68381229056, ramUsed: 6e10,
      gpus: [{ model: 'RTX 4070', memoryType: 'dedicated', vramGB: 12, sampledAt: iso(), utilAvailable: true, util: 0.6, busy: true, memoryHeld: false,
        memTotal: 12878610432, memUsed: 6789491957, temp: 56, power: 46 }] },
    { id: 'thu-ga-win-01', label: 'duplicate', place: '總務處', gpus: [] },
    { id: 'thu-ga-bad', label: 'see 192.0.2.75', place: '總務處', gpus: [] },
    { id: '../etc', label: 'bad id', gpus: [] }] });
const upstream = http.createServer((req, res) => {
  hits++; lastAuth = req.headers.authorization ?? '';
  if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401).end(); return; }
  if (mode === 'down') { res.writeHead(503).end(); return; }
  if (mode === 'redirect') { res.writeHead(302, { Location: 'http://127.0.0.1:1/' }).end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(snapshot()));
});
const upPort = await freePort();
await new Promise(r => upstream.listen(upPort, '127.0.0.1', r));

const port = await freePort();
const api = `http://127.0.0.1:${port}`;
let log = '';
const server = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), path.join(root, 'server.ts')], {
  cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, NODE_ENV: 'production', PORT: String(port), ADMIN_PASSWORD: 'synthetic-admin', PROMETHEUS_URL: '', GPU_TELEMETRY_URL: '',
    THU_GA_API_KEY: KEY, THU_GA_URL: `http://127.0.0.1:${upPort}/api/gpus`, THU_GA_INTERVAL_MS: '400' } });
server.stdout.on('data', d => { log += d; });
server.stderr.on('data', d => { log += d; if (process.env.VERBOSE) process.stderr.write(d); });
const gpus = async () => { const r = await fetch(api + '/api/gpus'); assert.equal(r.status, 200); return { body: await r.text() }; };
const thuOf = d => d.machines.filter(m => m.source === 'thu-ga');
for (let i = 0; i < 150; i++) { try { if ((await fetch(api + '/api/gpus')).ok) break; } catch { /* starting */ } await sleep(200); }

let failures = 0, passed = 0;
const check = async (title, fn) => {
  try { await fn(); passed++; console.log(`ok   ${title}`); }
  catch (e) { failures++; console.log(`FAIL ${title}\n     ${e.message}`); }
};

try {
  await check('server sends the key as a bearer token', async () => {
    await sleep(600);
    assert.ok(hits > 0); assert.equal(lastAuth, `Bearer ${KEY}`);
  });

  await check('partner machines appear once each, invalid ones dropped', async () => {
    const d = JSON.parse((await gpus()).body);
    const thu = thuOf(d);
    assert.deepEqual(thu.map(m => m.id).sort(), ['thu-ga-spark-01', 'thu-ga-spark-02', 'thu-ga-spark-03', 'thu-ga-spark-04', 'thu-ga-win-01']);
    assert.ok(thu.every(m => m.place === '總務處'));
    assert.equal(thu.find(m => m.id === 'thu-ga-win-01').label, 'Win-01');
    assert.deepEqual(thu.filter(m => m.id.includes('spark')).map(m => m.label), ['DGX Spark-1', 'DGX Spark-2', 'DGX Spark-3', 'DGX Spark-4']);
  });

  await check('public view hides CPU threads and RAM size, keeps live values', async () => {
    const d = JSON.parse((await gpus()).body);
    const w = thuOf(d).find(m => m.id === 'thu-ga-win-01');
    assert.equal(w.cpuThreads, undefined); assert.equal(w.ramGB, undefined);
    assert.equal(w.online, true); assert.equal(w.gpus[0].util, 0.6); assert.equal(w.gpus[0].busy, true);
    const s = thuOf(d).find(m => m.id === 'thu-ga-spark-01');
    assert.equal(s.gpus[0].memoryType, 'unified'); assert.equal(s.gpus[0].unifiedMemoryGB, 128);
  });

  await check('totals are lab + partner, computed here (partner summary ignored)', async () => {
    const { summary, gpuModels } = JSON.parse((await gpus()).body);
    assert.equal(summary.machinesTracked, 1 + 5);
    assert.equal(summary.gpusTotal, 1 + 5);
    assert.equal(summary.vramTotalGB, 24 + 12);
    assert.equal(summary.unifiedMemoryGB, 4 * 128);
    assert.equal(summary.cpuThreadsTotal, 32 + 100);
    assert.equal(summary.ramTotalGB, 64 + 4 * 128 + 64);
    assert.equal(summary.gpusBusy, 2);
    assert.deepEqual(summary.byPlace['總務處'], { machinesTracked: 5, gpusTotal: 5, vramTotalGB: 12, cpuThreadsTotal: 100, ramTotalGB: 576, unifiedMemoryGB: 512 });
    assert.equal(summary.byPlace['ST430 機房'].machinesTracked, 1);
    assert.equal(gpuModels.find(m => m.model === 'NVIDIA GB10').count, 4);
  });

  await check('reading the same batch again keeps counts unchanged', async () => {
    const a = JSON.parse((await gpus()).body).summary; await sleep(900);
    const b = JSON.parse((await gpus()).body).summary;
    for (const k of ['machinesTracked', 'gpusTotal', 'vramTotalGB', 'unifiedMemoryGB', 'cpuThreadsTotal', 'ramTotalGB']) assert.equal(b[k], a[k], k);
  });

  await check('the key never reaches the browser', async () => {
    const { body } = await gpus();
    assert.ok(!body.includes(KEY)); assert.ok(!body.includes('127.0.0.1')); assert.ok(!body.includes('192.0.2.75'));
  });

  await check('partner outage: device list stays, live values clear after expiry', async () => {
    mode = 'down'; await sleep(2500);
    const thu = thuOf(JSON.parse((await gpus()).body));
    assert.equal(thu.length, 5);
    assert.ok(thu.every(m => m.online === null && m.cpuPercent === null && m.gpus.every(g => g.util === null && g.sampledAt === null)));
    const { summary } = JSON.parse((await gpus()).body);
    assert.equal(summary.machinesTracked, 6); assert.equal(summary.gpusBusy, 0);
  });

  await check('recovers by itself when the partner is back', async () => {
    mode = 'ok'; await sleep(900);
    const thu = thuOf(JSON.parse((await gpus()).body));
    assert.ok(thu.every(m => m.online === true));
  });

  for (const bad of ['redirect', 'wrong-source', 'expired']) {
    await check(`refuses a ${bad} response and keeps the last good list`, async () => {
      mode = bad; await sleep(2500);
      const thu = thuOf(JSON.parse((await gpus()).body));
      assert.equal(thu.length, 5); assert.ok(thu.every(m => m.online === null));
      mode = 'ok'; await sleep(900);
    });
  }

  await check('the key is not written to the log', async () => {
    assert.ok(!log.includes(KEY), 'key found in server output');
    assert.ok(/thu-ga: poll failed/.test(log));
  });
} finally {
  server.kill(); upstream.close();
  await sleep(300); await rm(work, { recursive: true, force: true }).catch(() => {});
}
console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
