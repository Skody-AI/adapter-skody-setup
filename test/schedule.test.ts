import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSchedule } from "../src/schedule.ts";

test("setup validates the versioned schedule document written for the image", () => {
  const valid = {
    version: 1,
    timezone: "America/New_York",
    snapshotSchedule: "@daily",
    deltaSchedule: "5,25,45 * * * *",
  };
  assert.deepEqual(parseSchedule(JSON.stringify(valid)), valid);
  for (const value of [
    null,
    [],
    { ...valid, version: 2 },
    { ...valid, timezone: "invalid" },
    { ...valid, deltaSchedule: "61 * * * *" },
  ])
    assert.throws(() => parseSchedule(JSON.stringify(value)));
  assert.throws(() => parseSchedule("broken JSON"));
});
