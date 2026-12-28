import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { transform } from "esbuild";

const temporary = resolve(".agent/temp/launcher-cli-tests");
await mkdir(temporary, { recursive: true });
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(temporary, "run-"));
  const cleanup: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const close of cleanup) await close();
    await rm(directory, { recursive: true, force: true });
  });
  await mkdir(join(directory, "bin"));
  await mkdir(join(directory, "secrets"));
  await writeFile(
    join(directory, "run.sh"),
    (await readFile(new URL("../templates/run.sh", import.meta.url), "utf8")).replaceAll("{{INSTANCE}}", "main")
  );
  const command = process.env.SETUP_TEST_EXE
    ? [resolve(process.env.SETUP_TEST_EXE)]
    : [process.execPath, resolve("dist/adapter-skody-setup.mjs")];
  await writeFile(
    join(directory, "adapter-skody-setup"),
    `#!/bin/sh\nexec ${command.map(shellQuote).join(" ")} "$@"\n`,
    { mode: 0o755 }
  );
  await writeFile(join(directory, ".env"), "RUNNER_PULL_POLICY=never\nSKODY_URL=https://test.invalid\n");
  await writeFile(
    join(directory, "bin/docker"),
    `#!${process.execPath}\n` +
      (
        await transform(await readFile(new URL("./fixtures/docker.ts", import.meta.url), "utf8"), {
          loader: "ts",
          format: "esm",
        })
      ).code,
    { mode: 0o755 }
  );
  const start = (extra: NodeJS.ProcessEnv = {}) => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("RUNNER_") && key !== "SKODY_URL")
    );
    const child = spawn("sh", [join(directory, "run.sh")], {
      env: {
        ...env,
        PATH: `${join(directory, "bin")}:${process.env.PATH}`,
        TEST_DOCKER_READY: join(directory, "ready"),
        ...extra,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (part) => {
      output += part;
    });
    child.stderr.on("data", (part) => {
      output += part;
    });
    const result = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    cleanup.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        const pid = Number(await readFile(join(directory, "ready"), "utf8").catch(() => ""));
        if (pid > 0)
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            /* Already exited. */
          }
      }
      await result;
    });
    return { child, result, output: () => output };
  };
  const logs = async () => {
    const [id] = await readdir(join(directory, "data/runs"));
    return {
      console: await readFile(join(directory, "data/runs", id, "launcher.log"), "utf8"),
      diagnostics: await readFile(join(directory, "data/runs", id, "diagnostics.ndjson"), "utf8").catch(() => ""),
    };
  };
  return { directory, start, logs };
}

test("the installed wrapper maps idle exit 76 to success and removes the run directory", async (t) => {
  const f = await fixture(t);
  const invocation = f.start();
  assert.equal(await invocation.result, 0, invocation.output());
  assert.deepEqual(await readdir(join(f.directory, "data/runs")), []);
});

test("wrapper preserves the Docker exit code and writes startup NDJSON", async (t) => {
  const f = await fixture(t);
  const invocation = f.start({ TEST_DOCKER_EXIT: "23" });
  assert.equal(await invocation.result, 23, invocation.output());
  const record = JSON.parse((await f.logs()).diagnostics);
  assert.match((await f.logs()).console, /synthetic Docker stdout/);
  assert.match((await f.logs()).console, /synthetic Docker stderr/);
  assert.equal(record.metadata.event, "execution.finished");
  assert.equal(record.metadata.exitCode, 23);
});

test("wrapper maps recorded runner failure 77 to exit 1 without a duplicate report", async (t) => {
  const f = await fixture(t);
  const invocation = f.start({ TEST_DOCKER_EXIT: "77" });
  assert.equal(await invocation.result, 1, invocation.output());
  assert.match((await f.logs()).console, /synthetic Docker stdout/);
  assert.equal((await f.logs()).diagnostics, "");
});

test("the executable ignores .env.local and reads the deployment's explicit .env", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.directory, ".env.local"), "RUNNER_PULL_POLICY=unexpected-autoload\n");
  const invocation = f.start();
  assert.equal(await invocation.result, 0, invocation.output());
  assert.deepEqual(await readdir(join(f.directory, "data/runs")), []);
});

test("the executable does not load an ambient bunfig preload", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.directory, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  await writeFile(join(f.directory, "preload.ts"), 'throw new Error("Unexpected bunfig preload");\n');
  const invocation = f.start();
  assert.equal(await invocation.result, 0, invocation.output());
  assert.deepEqual(await readdir(join(f.directory, "data/runs")), []);
});

for (const [signal, code] of [
  ["SIGTERM", 143],
  ["SIGINT", 130],
] as const)
  test(
    `operator ${signal} reaches the running command and allows the next invocation`,
    { timeout: 15000 },
    async (t) => {
      const f = await fixture(t);
      const invocation = f.start({ TEST_DOCKER_WAIT: "1" });
      let ready = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        ready = Boolean(await readFile(join(f.directory, "ready"), "utf8").catch(() => ""));
        if (ready) break;
        await pause(25);
      }
      assert.ok(ready, invocation.output());
      invocation.child.kill(signal);
      assert.equal(await invocation.result, code);
      assert.ok((await f.logs()).console.includes(`Docker received ${signal}`));
      await pause(1100); // Execution IDs have second precision.
      const next = f.start();
      assert.equal(await next.result, 0, next.output());
    }
  );
