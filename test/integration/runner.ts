import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { chalk } from "zx";

// An ERP-free fixture: exercise the installed Compose mounts and numeric identity.
// Canonical's extraction, API and retention algorithms have their own tests.
assert.notEqual(process.getuid!(), 0);
const config = JSON.parse(await readFile("/config/adapter.config.json", "utf8"));
// Interactive setup selects the adapter by provider; imported configs can also name the schema.
assert.equal(config.ERP_SCHEMA ?? "jobboss", "jobboss");
assert.equal(config.ERP_CONNECTION.provider, "jobboss-sqlserver");
assert.equal(
  (await readFile("/run/secrets/skody-api-key", "utf8")).trim(),
  config.fixtureKey ?? "integration-fixture-key"
);
assert.equal(process.env.SKODY_URL, config.fixtureTenant ?? "https://fixture.invalid");
if (process.argv.length === 3 && process.argv[2] === "--check") {
  const control = JSON.parse(
    await readFile("/data/integration-control.json", "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "{}"; // A new interactive instance has no injected failure controls.
    })
  );
  await writeFile("/data/integration-check.json", JSON.stringify({ uid: process.getuid!(), gid: process.getgid!() }), {
    mode: 0o600,
  });
  console.log(chalk.blue(control.checkFails ? "Fixture health check failed." : "Fixture health check passed."));
  process.exit(control.checkFails ? 1 : 0);
}
assert.deepEqual(process.argv.slice(2), ["--mode", "snapshot"]);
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
await writeFile(
  join(directory, "tenant.json"),
  JSON.stringify({ tenant: process.env.SKODY_URL, database: config.ERP_CONNECTION.database }),
  { mode: 0o600 }
);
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
console.log(chalk.blue("Fixture container completed."));
