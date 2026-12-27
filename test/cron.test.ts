import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { inspectCron, installCron, validateSchedule } from "../src/cron.ts";

async function fixture(t: TestContext) {
  const temporary = resolve(".agent/temp/cron-tests");
  await mkdir(temporary, { recursive: true });
  const root = await mkdtemp(join(temporary, "cron-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    path: join(root, "cron"),
    options: {
      path: join(root, "cron"),
      directory: root,
      instance: "east",
      serviceUser: "skody-adapter-east",
      timezone: "America/New_York",
      owner: { uid: process.getuid!(), gid: process.getgid!() },
    },
  };
}

test("inspection is read-only; apply installs independent timezone-aware schedules", async (t) => {
  const f = await fixture(t);
  const plan = await inspectCron(f.options);
  await assert.rejects(stat(f.path), { code: "ENOENT" });
  await assert.rejects(stat(plan.schedulePath), { code: "ENOENT" });
  await installCron(plan, f.options.owner);
  assert.match(
    await readFile(f.path, "utf8"),
    /^\* \* \* \* \* skody-adapter-east .* run --instance east --mode snapshot --scheduled$/m
  );
  assert.deepEqual(JSON.parse(await readFile(plan.schedulePath, "utf8")), {
    version: 1,
    timezone: "America/New_York",
    snapshotSchedule: "0 1 * * *",
    deltaSchedule: "5,25,45 * * * *",
  });
  assert.deepEqual((await inspectCron(f.options)).changes, []);
});

test("timing is retained independently and explicit changes affect only the selected instance", async (t) => {
  const f = await fixture(t);
  const west = join(f.root, "west");
  await mkdir(west);
  const other = {
    ...f.options,
    directory: west,
    path: join(west, "cron"),
    instance: "west",
    serviceUser: "skody-adapter-west",
    timezone: "America/Los_Angeles",
  };
  await installCron(await inspectCron(other), other.owner);
  const before = await readFile(join(west, "schedule.json"), "utf8");
  await installCron(
    await inspectCron({ ...f.options, snapshotSchedule: "15 3 * * *", deltaSchedule: "7,27,47 * * * *" }),
    f.options.owner
  );
  const retained = await inspectCron(f.options);
  assert.equal(retained.snapshotSchedule, "15 3 * * *");
  assert.equal(retained.deltaSchedule, "7,27,47 * * * *");
  const changed = await inspectCron({ ...f.options, deltaSchedule: "*/10 * * * *" });
  await installCron(changed, f.options.owner);
  assert.equal(changed.snapshotSchedule, "15 3 * * *");
  assert.equal(await readFile(join(west, "schedule.json"), "utf8"), before);
});

test("reboot schedules use reboot dispatch and regular schedules use minute dispatch", async (t) => {
  const f = await fixture(t);
  const plan = await inspectCron({ ...f.options, snapshotSchedule: "@reboot" });
  assert.match(plan.contents, /^@reboot .* --mode snapshot --scheduled --reboot$/m);
  assert.match(plan.contents, /^\* \* \* \* \* .* --mode delta --scheduled$/m);
});

test("invalid schedules and conflicting aliases fail before any writes", async (t) => {
  const f = await fixture(t);
  await assert.rejects(inspectCron({ ...f.options, deltaSchedule: "61 * * * *" }), /Invalid cron schedule/);
  await assert.rejects(
    inspectCron({ ...f.options, schedule: "0 1 * * *", snapshotSchedule: "0 2 * * *" }),
    /must agree/
  );
  await assert.rejects(stat(f.path), { code: "ENOENT" });
});

test("schedule and cron permissions are repaired and linked files rejected", async (t) => {
  const f = await fixture(t);
  const plan = await inspectCron(f.options);
  await installCron(plan, f.options.owner);
  await chmod(plan.schedulePath, 0o666);
  const repair = await inspectCron(f.options);
  assert.match(repair.changes.join("\n"), /Repair ownership/);
  await installCron(repair, f.options.owner);
  assert.equal((await stat(plan.schedulePath)).mode & 0o777, 0o644);
  await rm(f.path);
  const target = join(f.root, "untouched");
  await writeFile(target, "untouched");
  await symlink(target, f.path);
  await assert.rejects(inspectCron(f.options));
  assert.equal(await readFile(target, "utf8"), "untouched");
});

test("standard cron fields, names, steps and nicknames remain supported", () => {
  for (const schedule of [
    "*/20 * * * *",
    "0-59/10 0,12 1-31 JAN-DEC SUN-SAT",
    "0 1 * * 7",
    "@daily",
    "@reboot",
    "*/60 * * * *",
  ])
    assert.equal(validateSchedule(schedule), schedule);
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
    "* * * * *\n@reboot",
    "# * * * *",
    "FOO=bar * * * *",
  ])
    assert.throws(() => validateSchedule(schedule), /Invalid cron schedule|one line/, schedule);
});
