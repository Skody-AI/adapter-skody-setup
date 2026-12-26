import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { launch } from "../src/launcher-process.ts";

const temporary = resolve(".agent/temp/launcher-process-tests");
await mkdir(temporary, { recursive: true });

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(temporary, "run-"));
  const path = join(directory, "console.log");
  const file = await open(path, "ax+", 0o600);
  t.after(async () => {
    await file.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    run: (args: string[]) => launch(args, { cwd: directory, env: process.env, consoleFd: file.fd }),
    output: () => readFile(path, "utf8"),
  };
}

test("zx passes arguments literally and writes both streams directly to the console file", async (t) => {
  const f = await fixture(t);
  const args = ["spaces and 'quotes'", "$(touch unexpected)", "`touch unexpected`", '"$HOME"', "line\nbreak"];
  assert.equal(
    await f.run([
      process.execPath,
      "-e",
      'process.stdout.write(JSON.stringify(process.argv.slice(1))); process.stderr.write("\\nstderr");',
      ...args,
    ]),
    0
  );
  assert.equal(await f.output(), JSON.stringify(args) + "\nstderr");
});

test("missing and non-executable commands retain shell exit codes and failure details", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run([join(f.directory, "missing-command")]), 127);
  const blocked = join(f.directory, "not-executable");
  await writeFile(blocked, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
  assert.equal(await f.run([blocked]), 126);
  assert.match(await f.output(), /missing-command/);
  assert.match(await f.output(), /not-executable/);
});

test("a signal termination retains its conventional exit code", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run([process.execPath, "-e", 'process.kill(process.pid, "SIGTERM")']), 143);
});

test(
  "GNU timeout still kills a child that ignores termination after the grace period",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t);
    assert.equal(
      await f.run([
        "timeout",
        "--kill-after=0.1s",
        "1s",
        process.execPath,
        "-e",
        'process.on("SIGTERM", () => console.error("ignored TERM")); setInterval(() => {}, 1000);',
      ]),
      137
    );
    assert.match(await f.output(), /ignored TERM/);
  }
);
