import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { probeEndpoint } from "../../src/connectivity.ts";

// Run only inside a network-isolated container whose resolver points to this silent DNS server.
const dns = createSocket("udp4");
let requests = 0;
dns.on("message", () => {
  requests++;
});
await new Promise<void>((resolve) => dns.bind(53, "127.0.0.1", resolve));
dns.unref();
const started = Date.now();
process.once("beforeExit", () => {
  const elapsedMs = Date.now() - started;
  console.log(JSON.stringify({ elapsedMs, requests }));
  assert.ok(requests > 0, "the probe must actually reach the silent DNS server");
  assert.ok(elapsedMs < 12_000, "native DNS must not keep setup alive after its 10s deadline");
});
for (const result of await Promise.all(
  [false, true].map((tls) =>
    probeEndpoint({ label: tls ? "API" : "ERP", host: "silent-dns.invalid", port: tls ? 443 : 1433, tls }, 10_000, [
      "/fixture/setup",
    ])
  )
)) {
  assert.equal(result.ok, false);
  assert.match(result.detail, /DNS timed out after 10s/);
}
