import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

// An ERP-free fixture: exercise the installed Compose mounts and numeric identity.
// Canonical's extraction, API and retention algorithms have their own tests.
assert.notEqual(process.getuid!(), 0);
assert.deepEqual(process.argv.slice(2), ["--mode", "snapshot"]);
const config = JSON.parse(await readFile("/config/adapter.config.json", "utf8"));
assert.equal(config.ERP_SCHEMA, "jobboss");
assert.equal((await readFile("/run/secrets/skody-api-key", "utf8")).trim(), "integration-fixture-key");
const id = process.env.RUNNER_EXECUTION_ID!;
assert.match(id, /^[a-f0-9-]{36}$/);
const directory = join("/data/runs", id);
await mkdir(directory, { recursive: true, mode: 0o700 });
const control = JSON.parse(await readFile("/data/integration-control.json", "utf8"));
await writeFile("/data/integration-ready", id, { mode: 0o600 });
while (JSON.parse(await readFile("/data/integration-control.json", "utf8")).wait) await pause(100);

// Prove that this identity can remove files created by the launcher or old installs.
for (const expired of control.remove ?? []) {
  assert.match(expired, /^[a-f0-9-]{36}$/);
  assert.notEqual(expired, id);
  await rm(join("/data/runs", expired), { recursive: true });
}
await writeFile(join(directory, "fixture.json"), JSON.stringify({ uid: process.getuid!(), gid: process.getgid!() }), {
  mode: 0o600,
});
await appendFile(
  join(directory, "diagnostics.ndjson"),
  JSON.stringify({
    timestamp: new Date().toISOString(),
    level: "info",
    message: "Fixture completed",
    metadata: { executionId: id, event: "execution.finished", exitCode: 0 },
  }) + "\n",
  { mode: 0o600 }
);
console.log("Fixture container completed.");
