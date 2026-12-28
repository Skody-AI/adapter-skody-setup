import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const executable = process.env.SETUP_TEST_EXE;
const directory = resolve(".agent/temp/cli-test");
await mkdir(directory, { recursive: true });

function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(
    executable ?? process.execPath,
    executable ? args : [resolve("dist/adapter-skody-setup.mjs"), ...args],
    {
      cwd: directory,
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, ...env },
    }
  );
  assert.ifError(result.error);
  return result;
}

test("help works away from a checkout without root or configuration", () => {
  const result = cli(["--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Ubuntu Server 24.04/);
  assert.match(result.stdout, /--api-key-file/);
  assert.match(result.stdout, /--apply/);
  assert.match(result.stdout, /--force.*connectivity/);
  assert.match(result.stdout, /--instance/);
  assert.match(result.stdout, /without changing the host timezone/);
  assert.match(result.stdout, /--schedule/);
  assert.match(result.stdout, /--snapshot-schedule/);
  assert.match(result.stdout, /--delta-schedule/);
  assert.match(result.stdout, /01:00–03:00/);
  assert.match(result.stdout, /every 20 minutes/);
  assert.match(result.stdout, /at :05\/:25\/:45/);
  assert.match(result.stdout, /public image needs no registry credentials/);
  assert.match(result.stdout, /health check for configuration, storage, ERP access, and Skody API access/);
  assert.match(result.stdout, /does not run a snapshot/);
  assert.doesNotMatch(result.stdout, /--yes/);
});

test("version reports Git identity and date without a manual version number", () => {
  const result = cli(["--version"]);
  assert.equal(result.status, 0, result.stderr);
  const identity = JSON.parse(result.stdout);
  assert.ok(identity.revision);
  assert.ok(Number.isFinite(Date.parse(identity.builtAt)));
  assert.equal(typeof identity.dirty, "boolean");
  if (identity.revision !== "uncommitted") {
    assert.match(identity.revision, /^[a-f0-9]{40}$/);
    assert.ok(Number.isFinite(Date.parse(identity.commitDate)));
  }
  const startup = cli(["--help"]);
  assert.equal(startup.status, 0, startup.stderr);
  const version = identity.revision === "uncommitted" ? "uncommitted" : `sha-${identity.revision.slice(0, 12)}`;
  assert.ok(startup.stdout.split("\n")[0].includes(version));
  assert.ok(startup.stdout.includes(`Commit date: ${identity.commitDate || "unavailable (source build)"}`));
  assert.equal(startup.stdout.includes("(local changes)"), identity.dirty);
});

test("run help works without setup, root, or configuration", () => {
  const result = cli(["run", "--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Never performs setup/);
  assert.match(result.stdout, /--mode snapshot/);
  assert.match(result.stdout, /deltaEnabled/);
});

test("NO_COLOR disables setup colors even when FORCE_COLOR is enabled", () => {
  const enabled = cli(["--help"], { FORCE_COLOR: "1", NO_COLOR: undefined });
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.match(enabled.stdout, /\u001b/);
  const disabled = cli(["--help"], { FORCE_COLOR: "1", NO_COLOR: "1" });
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.doesNotMatch(disabled.stdout, /\u001b/);
});

test("run rejects setup flags instead of provisioning the host", () => {
  const result = cli(["run", "--apply"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown option/);
  assert.doesNotMatch(result.stdout, /Install|Continue|SQL/);
});

test("the launcher requires an explicit instance before starting any run", () => {
  const result = cli(["run"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--instance/);
});

test("rejects unexpected flags before touching the host", () => {
  const result = cli(["--unknown-flag"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown option/);
});

test("the removed --yes flag cannot authorize setup changes", () => {
  const result = cli(["--yes"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown option/);
});

test("non-root setup stops before any install or prompts", { skip: process.getuid?.() === 0 }, () => {
  const result = cli(["--apply"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sudo|Ubuntu Server/);
});
