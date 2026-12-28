import assert from "node:assert/strict";
import { appendFile, readFile, rm, stat, writeFile } from "node:fs/promises";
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
const schedule = JSON.parse(await readFile("/run/skody/schedule.json", "utf8"));
assert.equal(schedule.timezone, config.IANA_TIMEZONE);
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
if (process.argv.includes("--scheduled")) {
  assert.deepEqual(process.argv.slice(2), ["--scheduled"]);
  // This fixture only distinguishes the test's disabled schedule from enabled ticks.
  // The real image's IANA, DST, claims and dispatch logic are tested in canonical.
  if (schedule.snapshotSchedule === "0 0 31 2 *") {
    process.exit(76);
  }
} else assert.deepEqual(process.argv.slice(2), ["--mode", "snapshot"]);
const id = process.env.RUNNER_EXECUTION_ID!;
assert.match(id, /^[a-z][a-z0-9-]*-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ$/);
const directory = join("/data/runs", id);
assert.ok((await stat(directory)).isDirectory(), "the launcher creates the directory before starting Docker");
const control = JSON.parse(await readFile("/data/integration-control.json", "utf8"));
await writeFile("/data/integration-ready", id, { mode: 0o600 });
while (JSON.parse(await readFile("/data/integration-control.json", "utf8")).wait) await pause(100);

// Prove that this identity can remove files created by the launcher or old installs.
for (const expired of control.remove ?? []) {
  assert.match(expired, /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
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
    message: control.runFails ? "Fixture failed" : "Fixture completed",
    metadata: { executionId: id, event: "execution.finished", exitCode: control.runFails ? 1 : 0 },
  }) + "\n",
  { mode: 0o600 }
);
console.log(chalk.blue("Fixture container completed."));
await writeFile(join(directory, "console.log"), "Fixture container completed.\n", { mode: 0o600 });
process.exitCode = control.runFails ? 77 : 0;
