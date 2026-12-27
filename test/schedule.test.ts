import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { claimScheduledRun, dueRun, scheduledMinute } from "../src/schedule.ts";

test("two facilities match their own local hour on the same host", () => {
  const now = new Date("2026-12-27T06:00:00Z");
  assert.equal(scheduledMinute("0 1 * * *", "America/New_York", now), "2026-12-27T01:00");
  assert.equal(scheduledMinute("0 1 * * *", "America/Los_Angeles", now), undefined);
  assert.equal(
    scheduledMinute("0 1 * * *", "America/Los_Angeles", new Date("2026-12-27T09:00:00Z")),
    "2026-12-27T01:00"
  );
});

test("fractional offsets, names, Sunday aliases, ranges and day-field OR semantics work", () => {
  const sunday = new Date("2026-12-27T06:00:00Z");
  assert.ok(scheduledMinute("30 11 * * *", "Asia/Kolkata", sunday));
  for (const expression of ["0 6 * DEC SUN", "0 6 * * 7", "*/20 0-12/2 * * *", "0 6 1 * 0", "0 6 27 * 1", "@hourly"])
    assert.ok(scheduledMinute(expression, "UTC", sunday), expression);
  for (const expression of ["0 6 1 * 1", "0 6 * * MON-FRI", "1-59/10 6 * * *", "@reboot"])
    assert.equal(scheduledMinute(expression, "UTC", sunday), undefined, expression);
});

test("DST wall-clock scheduling skips absent times and does not claim a repeated hour twice", async (t) => {
  assert.equal(scheduledMinute("30 2 * * *", "America/New_York", new Date("2026-03-08T07:30:00Z")), undefined);
  const first = scheduledMinute("30 1 * * *", "America/New_York", new Date("2026-11-01T05:30:00Z"))!;
  const second = scheduledMinute("30 1 * * *", "America/New_York", new Date("2026-11-01T06:30:00Z"))!;
  assert.equal(first, second);
  const temporary = resolve(".agent/temp/schedule-tests");
  await mkdir(temporary, { recursive: true });
  const root = await mkdtemp(join(temporary, "clock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = { path: join(root, "last.json"), key: "America/New_York:30 1 * * *", minute: first };
  assert.equal(await claimScheduledRun(run), true);
  assert.equal(await claimScheduledRun({ ...run, minute: second }), false);
  assert.equal(await claimScheduledRun({ ...run, minute: "2026-11-02T01:30" }), true);
  assert.equal(JSON.parse(await readFile(run.path, "utf8")).minute, "2026-11-02T01:30");
});

test("reboot dispatch claims the host boot once and ordinary minute checks skip it", async (t) => {
  const temporary = resolve(".agent/temp/schedule-tests");
  await mkdir(temporary, { recursive: true });
  const root = await mkdtemp(join(temporary, "boot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "data"));
  await writeFile(
    join(root, "schedule.json"),
    JSON.stringify({
      version: 1,
      timezone: "UTC",
      snapshotSchedule: "@reboot",
      deltaSchedule: "0 1 * * *",
    })
  );
  assert.equal(await dueRun(root, "snapshot", new Date()), undefined);
  assert.equal(await dueRun(root, "delta", new Date(), true), undefined);
  const run = await dueRun(root, "snapshot", new Date(), true);
  assert.ok(run);
  assert.match(run.minute, /^[a-f0-9-]{36}$/);
  assert.equal(await claimScheduledRun(run), true);
  assert.equal(await claimScheduledRun(run), false);
  assert.equal(await claimScheduledRun({ ...run, minute: "00000000-0000-0000-0000-000000000000" }), true);
});
