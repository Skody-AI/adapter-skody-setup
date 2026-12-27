import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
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
    run: (args: string[], output?: (chunk: string | Buffer, stream: "stdout" | "stderr") => void) =>
      launch(args, { cwd: directory, env: process.env, consoleFd: file.fd, output }),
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

test("terminal output retains colors while captured output handles split ANSI and UTF-8", async (t) => {
  const f = await fixture(t);
  const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  assert.equal(
    await f.run(
      [
        process.execPath,
        "--input-type=module",
        "-e",
        `import { setTimeout } from "node:timers/promises";
     const bytes = Buffer.from("\\u001b[34minfo\\u001b[39m: 雪\\n");
     for (const byte of bytes) {
       process.stdout.write(Buffer.from([byte]));
       await setTimeout(5);
     }
     process.stderr.write("\\u001b[31merror\\u001b[39m: failed\\n");`,
      ],
      (chunk, stream) => output[stream].push(Buffer.from(chunk))
    ),
    0
  );
  assert.equal(Buffer.concat(output.stdout).toString(), "\u001b[34minfo\u001b[39m: 雪\n");
  assert.equal(Buffer.concat(output.stderr).toString(), "\u001b[31merror\u001b[39m: failed\n");
  assert.equal(await f.output(), "info: 雪\nerror: failed\n");
});

test("output failures stop the child and reject instead of silently losing diagnostics", async (t) => {
  const f = await fixture(t);
  const failure = new Error("output closed");
  await assert.rejects(
    f.run([process.execPath, "-e", 'process.stdout.write("started"); setInterval(() => {}, 1000);'], () => {
      throw failure;
    }),
    (error) => error === failure
  );
  assert.equal(await f.output(), "started");
});

test("a short OS write cannot turn truncated diagnostics into a successful run", async (t) => {
  const f = await fixture(t);
  const path = join(f.directory, "limited.log");
  const code = await f.run([
    "prlimit",
    "--fsize=4096:4096",
    process.execPath,
    "--input-type=module",
    "-e",
    `import { openSync, closeSync } from "node:fs";
     const { launch } = await import(process.argv[1]);
     const fd = openSync(process.argv[2], "w", 0o600);
     try {
       await launch([process.execPath, "-e", 'process.stdout.write("x".repeat(16384));'], {
         cwd: process.cwd(), env: process.env, consoleFd: fd,
       });
     } finally { closeSync(fd); }`,
    new URL("../src/launcher-process.ts", import.meta.url).href,
    path,
  ]);
  assert.notEqual(code, 0, "a log truncated at the file-size limit must fail");
  assert.match(await f.output(), /EFBIG|file too large/);
  assert.equal((await stat(path)).size, 4096);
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
