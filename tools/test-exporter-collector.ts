// A request that ignores its abort signal must not freeze the other machines.
import assert from "node:assert/strict";
import { ExporterCollector, type ExporterTarget } from "../exporter-collector";

const target = (id: number): ExporterTarget => ({ machineId: `inv-${id}`, capacityHostId: `inv-${id}`, kind: "node", url: `http://host-${id}/metrics` });
const body = 'node_cpu_seconds_total{cpu="0",mode="idle"} 1\nnode_memory_MemTotal_bytes 100\nnode_memory_MemAvailable_bytes 40\n';
for (const stuck of ["connect", "body"]) {
  let hang = true;
  const fetcher = (async (url: any) => {
    if (!hang || !String(url).includes("host-1/")) return new Response(body);
    if (stuck === "connect") return new Promise<Response>(() => {});
    return { ok: true, headers: new Headers(), text: () => new Promise<string>(() => {}) } as unknown as Response;
  }) as typeof fetch;
  const collector = new ExporterCollector([target(1), target(2)], fetcher, 6, 50);
  const ended = await Promise.race([collector.refresh().then(() => true), new Promise(r => setTimeout(() => r(false), 1000))]);
  assert.equal(ended, true, `refresh() froze on a stuck ${stuck}`);
  assert.equal(collector.snapshot("inv-1")?.telemetryStatus, "collector-error");
  assert.equal(collector.snapshot("inv-2")?.telemetryStatus, "healthy");
  hang = false;
  await collector.refresh();
  assert.equal(collector.snapshot("inv-1")?.telemetryStatus, "healthy", "must recover by itself");
}
console.log("exporter collector: ok");
