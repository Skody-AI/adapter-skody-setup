import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { inspectCron, installCron, validateSchedule } from "../src/cron.ts";

async function fixture(t: TestContext, current?: string) {
  const temporary = resolve(".agent/temp/cron-tests");
  await mkdir(temporary, { recursive: true });
  const root = await mkdtemp(join(temporary, "cron-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "skody-adapter");
  if (current !== undefined) await writeFile(path, current, { mode: 0o644 });
  const options = {
    path,
    directory: "/opt/skody-adapter",
    owner: { uid: process.getuid!(), gid: process.getgid!() },
  };
  return { options, path };
}

const deltaEntry =
  "# Delta execution is controlled by Skody's deltaEnabled flag.\n" +
  "5,25,45 * * * * skody-adapter /opt/skody-adapter/adapter-skody-setup run --mode delta\n";

test("fresh setup offsets twenty-minute delta invocations from the daily snapshot start", async (t) => {
  const f = await fixture(t);
  const plan = await inspectCron(f.options);
  assert.match(plan.changes.join("\n"), /Install cron schedule 0 1/);
  assert.equal(plan.snapshotSchedule, "0 1 * * *");
  assert.equal(plan.deltaSchedule, "5,25,45 * * * *");
  await assert.rejects(stat(f.path), { code: "ENOENT" });
  await installCron(plan, f.options.owner);
  assert.equal(
    await readFile(f.path, "utf8"),
    "0 1 * * * skody-adapter /opt/skody-adapter/adapter-skody-setup run --mode snapshot\n" + deltaEntry
  );
  assert.equal((await stat(f.path)).mode & 0o777, 0o644);
});

test("valid customer timing, comments, environment and wrapper are preserved byte for byte", async (t) => {
  const current =
    '# Customer schedule\nMAILTO=""\n15 3 * * mon-fri skody-adapter /opt/skody-adapter/run.sh --mode snapshot\n' +
    deltaEntry;
  const f = await fixture(t, current);
  const before = await stat(f.path);
  const plan = await inspectCron(f.options);
  assert.deepEqual(plan.changes, []);
  await installCron(plan, f.options.owner);
  assert.equal(await readFile(f.path, "utf8"), current);
  assert.equal((await stat(f.path)).mtimeMs, before.mtimeMs);
});

test("apply repairs an old root entry and permissions without changing its schedule", async (t) => {
  const f = await fixture(t, "# Retain this\n@daily root /opt/skody-adapter/run.sh");
  await chmod(f.path, 0o666);
  const plan = await inspectCron(f.options);
  assert.match(plan.changes.join("\n"), /replacing root/);
  assert.match(plan.changes.join("\n"), /permissions/);
  assert.match(await readFile(f.path, "utf8"), /@daily root/);
  await installCron(plan, f.options.owner);
  assert.equal(
    await readFile(f.path, "utf8"),
    "# Retain this\n@daily skody-adapter /opt/skody-adapter/run.sh --mode snapshot\n" + deltaEntry
  );
  assert.equal((await stat(f.path)).mode & 0o777, 0o644);
});

test("an explicit schedule changes timing only after apply", async (t) => {
  const f = await fixture(t, "0 1 * * * skody-adapter /opt/skody-adapter/run.sh\n");
  const plan = await inspectCron({ ...f.options, schedule: "*/20 * * * *" });
  assert.match(plan.changes.join("\n"), /Change cron schedule/);
  assert.match(await readFile(f.path, "utf8"), /^0 1/);
  const before = await stat(f.path);
  await installCron(plan, f.options.owner);
  assert.match(await readFile(f.path, "utf8"), /^\*\/20/);
  assert.notEqual(Math.floor((await stat(f.path)).mtimeMs / 1000), Math.floor(before.mtimeMs / 1000));
});

test("legacy twenty-minute invocations remain snapshots when the mode becomes explicit", async (t) => {
  const current = "*/20 * * * * skody-adapter /opt/skody-adapter/adapter-skody-setup run\n";
  const f = await fixture(t, current);
  const plan = await inspectCron(f.options);
  assert.equal(plan.snapshotSchedule, "*/20 * * * *");
  assert.equal(await readFile(f.path, "utf8"), current);
  await installCron(plan, f.options.owner);
  const installed = await readFile(f.path, "utf8");
  assert.ok(installed.startsWith(current.trimEnd() + " --mode snapshot\n"));
  assert.ok(installed.endsWith(deltaEntry));
  assert.deepEqual((await inspectCron(f.options)).changes, []);
});

test("each schedule is configurable, persisted and preserved independently", async (t) => {
  const f = await fixture(t);
  const plan = await inspectCron({
    ...f.options,
    snapshotSchedule: "15 3 * * *",
    deltaSchedule: "7,27,47 * * * *",
  });
  await assert.rejects(stat(f.path), { code: "ENOENT" });
  await installCron(plan, f.options.owner);
  const contents = await readFile(f.path, "utf8");
  assert.match(contents, /^15 3 .* --mode snapshot$/m);
  assert.match(contents, /^7,27,47 .* --mode delta$/m);
  assert.equal(contents.split("\n").filter((line) => line && !line.startsWith("#")).length, 2);
  const preserved = await inspectCron(f.options);
  assert.deepEqual(preserved.changes, []);
  assert.equal(preserved.deltaSchedule, "7,27,47 * * * *");
  const changed = await inspectCron({ ...f.options, deltaSchedule: "*/10 * * * *" });
  assert.equal(await readFile(f.path, "utf8"), contents);
  await installCron(changed, f.options.owner);
  assert.match(await readFile(f.path, "utf8"), /^\*\/10 .* --mode delta$/m);
  assert.equal(changed.snapshotSchedule, "15 3 * * *");
});

test("a commented delta entry retains its timing and is activated only on apply", async (t) => {
  const current =
    "0 1 * * * skody-adapter /opt/skody-adapter/run.sh --mode snapshot\n" +
    "# 7,27,47 * * * * skody-adapter /opt/skody-adapter/adapter-skody-setup run --mode delta\n";
  const f = await fixture(t, current);
  const plan = await inspectCron(f.options);
  assert.match(plan.changes.join("\n"), /Enable delta cron schedule/);
  assert.equal(await readFile(f.path, "utf8"), current);
  await installCron(plan, f.options.owner);
  assert.match(await readFile(f.path, "utf8"), /^7,27,47 .* --mode delta$/m);
  assert.deepEqual((await inspectCron(f.options)).changes, []);
});

test("invalid delta timing and conflicting snapshot aliases stop before installation", async (t) => {
  const f = await fixture(t);
  await assert.rejects(inspectCron({ ...f.options, deltaSchedule: "61 * * * *" }), /Invalid cron schedule/);
  await assert.rejects(
    inspectCron({ ...f.options, schedule: "0 1 * * *", snapshotSchedule: "0 2 * * *" }),
    /must agree/
  );
  await assert.rejects(stat(f.path), { code: "ENOENT" });
});

test("invalid schedules stop before changing the installed job", async (t) => {
  const f = await fixture(t, "61 * * * * skody-adapter /opt/skody-adapter/run.sh\n");
  await assert.rejects(inspectCron(f.options), /Invalid cron schedule/);
  assert.match(await readFile(f.path, "utf8"), /^61 /);
});

test("duplicate jobs and unexpected commands are not silently overwritten", async (t) => {
  for (const current of [
    "0 1 * * * root /custom/launcher\n",
    "0 1 * * * root /opt/skody-adapter/run.sh\n0 2 * * * root /opt/skody-adapter/run.sh\n",
  ]) {
    const f = await fixture(t, current);
    await assert.rejects(inspectCron(f.options), /must (contain|invoke)/);
    assert.equal(await readFile(f.path, "utf8"), current);
  }
});

test("a disabled file is reported as needing a schedule, not as ready", async (t) => {
  const f = await fixture(t, "# No active job\n");
  const plan = await inspectCron(f.options);
  assert.match(plan.changes.join("\n"), /Install cron schedule/);
  assert.equal(await readFile(f.path, "utf8"), "# No active job\n");
});

test("standard cron fields, names, steps and nicknames are supported", () => {
  for (const schedule of [
    "*/20 * * * *",
    "0-59/10 0,12 1-31 JAN-DEC SUN-SAT",
    "0 1 * * 7",
    "@daily",
    "@reboot",
    "*/60 * * * *",
  ]) {
    assert.equal(validateSchedule(schedule), schedule);
  }
});

test("invalid field ranges, steps and unsupported syntax fail even before cron is installed", () => {
  for (const schedule of [
    "61 * * * *",
    "0 25 * * *",
    "0 0 0 * *",
    "0 0 * 13 *",
    "0 0 * * 8",
    "*/0 * * * *",
    "10-5 * * * *",
    "5/2 * * * *",
    "* * * * fro",
    "* * * * 1,,2",
    "* * * * ?",
    "* * * * 1-2-3",
    "* * * * */2/3",
    "@invalid",
  ]) {
    assert.throws(() => validateSchedule(schedule), /Invalid cron schedule/, schedule);
  }
});

test("newlines cannot inject another cron entry", async (t) => {
  const f = await fixture(t);
  await assert.rejects(inspectCron({ ...f.options, schedule: "* * * * *\n@reboot" }), /one line/);
});

test("a schedule cannot disguise itself as a cron comment or environment assignment", async (t) => {
  const f = await fixture(t);
  for (const schedule of ["# * * * *", "FOO=bar * * * *"]) {
    await assert.rejects(inspectCron({ ...f.options, schedule }), /Invalid cron schedule/);
  }
});

test("linked cron files are rejected without modifying their targets", async (t) => {
  const f = await fixture(t);
  const target = `${f.path}.target`;
  await writeFile(target, "unchanged");
  await symlink(target, f.path);
  await assert.rejects(inspectCron(f.options));
  assert.equal(await readFile(target, "utf8"), "unchanged");
});
