import assert from "node:assert/strict";
import { test } from "node:test";
import { runnerColorArgs } from "../src/console-color.ts";

test("Compose gets explicit color settings for terminals, pipes, overrides, and opt-outs", () => {
  for (const [env, terminal, expected] of [
    [{}, true, "1"],
    [{}, false, "0"],
    [{ TERM: "dumb" }, true, "0"],
    [{ FORCE_COLOR: "3" }, false, "3"],
    [{ FORCE_COLOR: "" }, false, "1"],
    [{ FORCE_COLOR: "true" }, false, "1"],
    [{ FORCE_COLOR: "false" }, true, "0"],
    [{ FORCE_COLOR: "0" }, true, "0"],
    [{ FORCE_COLOR: "invalid" }, true, "0"],
  ] as const) {
    assert.deepEqual(runnerColorArgs(env, terminal), ["--env", `FORCE_COLOR=${expected}`]);
  }
  for (const NO_COLOR of ["", "1"]) {
    assert.deepEqual(runnerColorArgs({ NO_COLOR, FORCE_COLOR: "3" }, true), ["--env", "NO_COLOR=1"]);
  }
});
