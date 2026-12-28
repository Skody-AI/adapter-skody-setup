import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { runAdapter } from "../src/launcher.ts";
import type { Launch } from "../src/launcher-process.ts";
import { runnerColorArgs } from "../src/console-color.ts";

const temporary = resolve(".agent/temp/launcher-tests");
await mkdir(temporary, { recursive: true });

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(temporary, "run-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "secrets"));
  await writeFile(join(directory, "secrets/skody-api-key"), "fixture-key\n");
  await writeFile(join(directory, ".env"), "SKODY_URL=https://file.invalid\nRUNNER_PULL_POLICY=never\n");
  const commands: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const uploaded: Array<{ url: string; init: RequestInit }> = [];
  const state = { pullCode: 0, runCode: 76, uploadFails: false, output: "Docker output\n" };
  const execute: Launch = async (args, options) => {
    commands.push({ args, env: { ...options.env } });
    writeSync(options.consoleFd, state.output);
    if (args.includes("pull")) return state.pullCode;
    return state.runCode;
  };
  const send: typeof fetch = async (url, init) => {
    uploaded.push({ url: String(url), init: init! });
    if (state.uploadFails) throw new Error("offline");
    return new Response(null, { status: 204 });
  };
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("RUNNER_") && key !== "SKODY_URL")
  );
  const dependencies = { instance: "main", directory, env, launch: execute, fetch: send };
  const records = async () => {
    const ids = await readdir(join(directory, "data/runs")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    return Promise.all(
      ids.map(async (id) => ({
        id,
        console: await readFile(join(directory, "data/runs", id, "launcher.log"), "utf8"),
        records: (await readFile(join(directory, "data/runs", id, "diagnostics.ndjson"), "utf8").catch(() => ""))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      }))
    );
  };
  return { directory, state, commands, uploaded, dependencies, records, run: () => runAdapter(dependencies) };
}

test("idle exit 76 leaves no execution directory", async (t) => {
  const f = await fixture(t);
  assert.equal(await runAdapter({ ...f.dependencies, scheduled: true }), 0);
  assert.equal(await runAdapter({ ...f.dependencies, scheduled: true }), 0);
  assert.equal(f.commands.length, 2);
  assert.ok(
    f.commands.every(({ args }) =>
      args
        .join(" ")
        .endsWith(
          `run --rm --no-deps --pull never -T ${runnerColorArgs(f.dependencies.env).join(" ")} adapter --scheduled`
        )
    )
  );
  assert.match(f.commands[0].env.RUNNER_EXECUTION_ID!, /^main-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ$/);
  assert.deepEqual(await f.records(), []);
  await assert.rejects(stat(join(f.directory, "data/.launcher")), { code: "ENOENT" });
  assert.equal(f.uploaded.length, 0);
});

for (const code of [0, 77])
  test(`completed execution (${code}) keeps pull and container output alongside untouched runner logs`, async (t) => {
    const f = await fixture(t);
    f.state.runCode = code;
    await writeFile(join(f.directory, ".env"), "SKODY_URL=https://file.invalid\nRUNNER_PULL_POLICY=always\n");
    const execute = f.dependencies.launch;
    const runnerConsole = "Runner's formatted log\n";
    let runnerDiagnostics = "";
    f.dependencies.launch = async (args, options) => {
      if (args.includes("run")) {
        const id = options.env.RUNNER_EXECUTION_ID!;
        const directory = join(f.directory, "data/runs", id);
        assert.ok((await stat(directory)).isDirectory());
        assert.match(await readFile(join(directory, "launcher.log"), "utf8"), /Image pull output/);
        runnerDiagnostics =
          JSON.stringify({
            metadata: { executionId: id, event: "execution.finished", exitCode: code === 77 ? 1 : code },
          }) + "\n";
        await writeFile(join(directory, "console.log"), runnerConsole);
        await writeFile(join(directory, "diagnostics.ndjson"), runnerDiagnostics);
      }
      f.state.output = args.includes("pull") ? "Image pull output\n" : "Container stdout and stderr\n";
      return execute(args, options);
    };
    assert.equal(await f.run(), code === 77 ? 1 : code);
    const [execution] = await f.records();
    assert.equal(execution.console, "Image pull output\nContainer stdout and stderr\n");
    const directory = join(f.directory, "data/runs", execution.id);
    assert.equal(await readFile(join(directory, "console.log"), "utf8"), runnerConsole);
    assert.equal(await readFile(join(directory, "diagnostics.ndjson"), "utf8"), runnerDiagnostics);
    assert.equal((await stat(join(directory, "launcher.log"))).mode & 0o777, 0o600);
    assert.equal(f.uploaded.length, 0);
  });

test("explicit snapshot mode reaches the container unchanged", async (t) => {
  const f = await fixture(t);
  assert.equal(await runAdapter({ ...f.dependencies, mode: "snapshot" }), 0);
  assert.deepEqual(f.commands[0].args.slice(-3), ["adapter", "--mode", "snapshot"]);
});

test("every tick reaches the image without the host interpreting schedule.json", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.directory, "schedule.json"), "The host must not parse this file.");
  assert.equal(await runAdapter({ ...f.dependencies, scheduled: true, now: new Date("2026-12-27T05:00:00Z") }), 0);
  assert.equal(f.commands.length, 1);
  assert.equal(f.uploaded.length, 0);
  const due = { ...f.dependencies, scheduled: true, now: new Date("2026-12-27T06:00:00.987Z") };
  assert.equal(await runAdapter(due), 0);
  assert.equal(await runAdapter(due), 0);
  assert.equal(f.commands.length, 3);
  assert.deepEqual(f.commands[0].args.slice(-2), ["adapter", "--scheduled"]);
  assert.equal(f.commands[1].env.RUNNER_EXECUTION_ID, "main-2026-12-27T06-00-00Z");
  assert.equal(f.uploaded.length, 0);
  assert.deepEqual(await f.records(), []);
});

test("delta mode reaches the container, which owns the API enablement check", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.directory, ".env"), "SKODY_URL=https://file.invalid\nRUNNER_PULL_POLICY=always\n");
  assert.equal(await runAdapter({ ...f.dependencies, mode: "delta" }), 0);
  assert.equal(f.commands.length, 2);
  assert.deepEqual(f.commands[1].args.slice(-3), ["adapter", "--mode", "delta"]);
  assert.equal(f.uploaded.length, 0);
});

test("reboot ticks pass the host boot ID into the image", async (t) => {
  const f = await fixture(t);
  assert.equal(await runAdapter({ ...f.dependencies, scheduled: true, reboot: true }), 0);
  assert.deepEqual(f.commands[0].args.slice(-3), ["adapter", "--scheduled", "--reboot"]);
  assert.equal(
    f.commands[0].env.RUNNER_HOST_BOOT_ID,
    (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()
  );
});

test("launcher carries color overrides into the runner and honors NO_COLOR", async (t) => {
  const f = await fixture(t);
  delete f.dependencies.env.NO_COLOR;
  f.dependencies.env.FORCE_COLOR = "2";
  assert.equal(await f.run(), 0);
  assert.ok(f.commands[0].args.join(" ").includes("--env FORCE_COLOR=2 adapter"));
  f.dependencies.env.NO_COLOR = "1";
  assert.equal(await f.run(), 0);
  assert.ok(f.commands[1].args.join(" ").includes("--env NO_COLOR=1 adapter"));
  assert.ok(!f.commands[1].args.some((arg) => arg.startsWith("FORCE_COLOR=")));
});

test("unknown modes fail before Docker without becoming snapshots", async (t) => {
  const f = await fixture(t);
  assert.equal(await runAdapter({ ...f.dependencies, mode: "typo" }), 2);
  assert.equal(f.commands.length, 0);
  assert.match((await f.records())[0].records[0].message, /--mode must be snapshot or delta/);
});

test("root invocations stop before creating root-owned run files", async (t) => {
  const f = await fixture(t);
  t.mock.method(process as NodeJS.Process & { getuid(): number }, "getuid", () => 0);
  await assert.rejects(f.run(), /sudo -u skody-adapter/);
  await assert.rejects(stat(join(f.directory, "data")), { code: "ENOENT" });
  assert.equal(f.commands.length, 0);
});

test("pulls once before running, with one execution ID and Docker configuration", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.directory, ".env"), "SKODY_URL=https://file.invalid\n");
  assert.equal(await f.run(), 0);
  assert.equal(f.commands.length, 2);
  assert.match(
    f.commands[0].args.join(" "),
    /^timeout --kill-after=30s 300s docker compose .* pull --policy always adapter$/
  );
  assert.equal(f.commands[0].env.RUNNER_EXECUTION_ID, f.commands[1].env.RUNNER_EXECUTION_ID);
  assert.equal(f.commands[0].env.DOCKER_CONFIG, join(f.directory, ".docker"));
});

for (const code of [1, 124, 137])
  test(`failed/timed-out pull (${code}) records one failure without using the cached image`, async (t) => {
    const f = await fixture(t);
    await writeFile(join(f.directory, ".env"), "SKODY_URL=https://file.invalid\nRUNNER_PULL_POLICY=always\n");
    f.state.pullCode = code;
    f.state.uploadFails = true;
    assert.equal(await f.run(), code);
    assert.equal(f.commands.length, 1);
    const [execution] = await f.records();
    assert.equal(execution.records.length, 1);
    assert.equal(execution.records[0].metadata.event, "execution.finished");
    assert.equal(execution.records[0].metadata.step, "image-pull");
    assert.equal(execution.records[0].metadata.exitCode, code);
    assert.equal(execution.records[0].metadata.executionId, f.commands[0].env.RUNNER_EXECUTION_ID);
    assert.ok(f.uploaded[0].url.endsWith(`/executions/${execution.id}/logs`));
    assert.equal(f.uploaded.length, 1);
  });

test("invalid policy stops before Docker with the existing usage exit code", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.directory, ".env"), "SKODY_URL=https://file.invalid\nRUNNER_PULL_POLICY=invalid\n");
  assert.equal(await f.run(), 2);
  assert.equal(f.commands.length, 0);
});

test("a slow pull does not block the next tick from reaching the runner", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.directory, ".env"), "SKODY_URL=https://file.invalid\nRUNNER_PULL_POLICY=always\n");
  let entered!: () => void;
  let unblock!: () => void;
  const enteredPull = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const execute = f.dependencies.launch;
  let firstPull = true;
  f.dependencies.launch = async (args, options) => {
    if (args.includes("pull") && firstPull) {
      firstPull = false;
      entered();
      await blocked;
    }
    return execute(args, options);
  };
  const dependencies = { ...f.dependencies, now: new Date("2026-12-27T06:00:00.987Z") };
  const active = runAdapter(dependencies);
  try {
    await enteredPull;
    assert.equal(await runAdapter({ ...dependencies, scheduled: true, now: new Date("2026-12-27T06:01:00Z") }), 0);
    assert.equal((await f.records()).length, 1, "the first launcher already owns its directory");
    assert.equal(f.uploaded.length, 0);
    assert.equal(f.commands.length, 2, "the second tick pulls and starts while the first pull is blocked");
    assert.equal(f.commands[1].args.at(-1), "--scheduled");
  } finally {
    unblock();
    assert.equal(await active, 0);
  }
  assert.equal(f.commands.length, 4);
  assert.notEqual(f.commands[1].env.RUNNER_EXECUTION_ID, f.commands[3].env.RUNNER_EXECUTION_ID);
  assert.deepEqual(await f.records(), []);
  await assert.rejects(stat(join(f.directory, "data/.launcher")), { code: "ENOENT" });
});

test("Docker failure retains bounded startup evidence and the original exit code", async (t) => {
  const f = await fixture(t);
  f.state.runCode = 23;
  f.state.output = "\t".repeat(15000) + 'quoted "error"\n雪\n\u001b[31mred\u001b[0m';
  assert.equal(await f.run(), 23);
  const [execution] = await f.records();
  const record = execution.records[0];
  assert.equal(record.metadata.event, "execution.finished");
  assert.equal(record.metadata.executionId, execution.id);
  assert.equal(record.metadata.truncated, true);
  assert.match(record.metadata.output, /quoted "error"\n雪/);
  assert.doesNotMatch(record.metadata.output, /\u001b/);
  assert.ok(Buffer.byteLength(String(f.uploaded[0].init.body)) <= 65536);
  assert.equal(JSON.stringify(record) + "\n", f.uploaded[0].init.body);
});

test("a container lock conflict produces a brief skip without uploading captured output", async (t) => {
  const f = await fixture(t);
  f.state.runCode = 75;
  assert.equal(await runAdapter({ ...f.dependencies, scheduled: true }), 0);
  assert.equal(f.uploaded.length, 0);
  assert.deepEqual(await f.records(), []);
  assert.equal(await f.run(), 75);
  const [execution] = await f.records();
  assert.match(execution.console, /Docker output/);
  assert.equal(execution.records.length, 1);
  const [record] = execution.records;
  assert.equal(record.metadata.event, "execution.skipped");
  assert.equal(record.metadata.reason, "overlap");
  assert.equal(record.metadata.exitCode, 75);
  assert.equal(record.metadata.output, undefined);
  assert.equal(record.metadata.truncated, undefined);
  assert.equal(f.uploaded.length, 1);
  assert.doesNotMatch(String(f.uploaded[0].init.body), /Docker output/);
});

test("startup failure appends to the same execution without replacing existing runner logs", async (t) => {
  const f = await fixture(t);
  f.state.runCode = 23;
  const execute = f.dependencies.launch;
  f.dependencies.launch = async (args, options) => {
    if (args.includes("run")) {
      const id = options.env.RUNNER_EXECUTION_ID!;
      const directory = join(f.directory, "data/runs", id);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "console.log"), "runner started\n");
      await writeFile(
        join(directory, "diagnostics.ndjson"),
        JSON.stringify({ metadata: { executionId: id, event: "execution.started" } }) + "\n"
      );
    }
    return execute(args, options);
  };
  assert.equal(await f.run(), 23);
  const executions = await f.records();
  assert.equal(executions.length, 1);
  const [execution] = executions;
  assert.deepEqual(
    execution.records.map((record) => record.metadata.event),
    ["execution.started", "execution.finished"]
  );
  assert.ok(execution.records.every((record) => record.metadata.executionId === execution.id));
  assert.equal(await readFile(join(f.directory, "data/runs", execution.id, "console.log"), "utf8"), "runner started\n");
  assert.equal(f.uploaded.length, 1);
});

test("runner exit 77 maps to failure without duplicate startup diagnostics", async (t) => {
  const f = await fixture(t);
  f.state.runCode = 77;
  assert.equal(await f.run(), 1);
  assert.equal(f.uploaded.length, 0);
});

test("instance settings override ambient values and API credentials never enter process arguments", async (t) => {
  const f = await fixture(t);
  f.state.runCode = 1;
  f.dependencies.env.SKODY_URL = "https://exported.invalid";
  f.dependencies.env.COMPOSE_PROJECT_NAME = "another-tenant";
  f.dependencies.env.ADAPTER_IMAGE = "another-image:local";
  f.dependencies.env.RUNNER_UID = "0";
  f.dependencies.env.RUNNER_GID = "0";
  assert.equal(await f.run(), 1);
  assert.equal(f.commands[0].env.RUNNER_UID, String(process.getuid!()));
  assert.equal(f.commands[0].env.RUNNER_GID, String(process.getgid!()));
  assert.match(f.uploaded[0].url, /^https:\/\/file.invalid\/api/);
  assert.equal(f.commands[0].env.COMPOSE_PROJECT_NAME, undefined);
  assert.equal(f.commands[0].env.ADAPTER_IMAGE, undefined);
  assert.ok(f.commands[0].args.join(" ").includes("--project-name skody-adapter-main"));
  assert.equal(new Headers(f.uploaded[0].init.headers).get("Authorization"), "Bearer fixture-key");
  assert.equal(f.uploaded[0].init.redirect, "error");
  assert.doesNotMatch(JSON.stringify(f.commands), /fixture-key/);
});

test("missing credentials keep startup diagnostics local", async (t) => {
  const f = await fixture(t);
  await rm(join(f.directory, "secrets/skody-api-key"));
  f.state.runCode = 1;
  assert.equal(await f.run(), 1);
  assert.equal(f.uploaded.length, 0);
  assert.equal((await f.records())[0].records.length, 1);
});

test("upload failure preserves the bootstrap error locally and retains its exit code", async (t) => {
  const f = await fixture(t);
  f.state.uploadFails = true;
  f.state.runCode = 23;
  assert.equal(await f.run(), 23);
  const [execution] = await f.records();
  assert.equal(execution.records.length, 1);
  assert.equal(execution.records[0].metadata.event, "execution.finished");
  assert.match(execution.console, /upload was unavailable/);
  assert.equal(f.uploaded.length, 1, "an upload warning does not trigger another upload");
});

for (const code of [1, 23])
  test(`an unwritable diagnostic file preserves command exit ${code}`, async (t) => {
    const f = await fixture(t);
    f.state.runCode = code;
    const execute = f.dependencies.launch;
    f.dependencies.launch = async (args, options) => {
      if (args.includes("run"))
        await mkdir(join(f.directory, "data/runs", options.env.RUNNER_EXECUTION_ID!, "diagnostics.ndjson"), {
          recursive: true,
        });
      return execute(args, options);
    };
    assert.equal(await f.run(), code);
    const [execution] = await f.records();
    assert.match(execution.console, /Cannot write launcher diagnostics/);
    assert.equal(f.uploaded.length, 1, "broken local diagnostics must not suppress the bootstrap report");
    assert.equal(JSON.parse(String(f.uploaded[0].init.body)).metadata.exitCode, code);
  });

test("an early runner logging failure retains launcher output and sends one bootstrap report", async (t) => {
  const f = await fixture(t);
  f.state.runCode = 1;
  f.state.output = "Cannot initialize execution diagnostics.\n";
  assert.equal(await f.run(), 1);
  const [execution] = await f.records();
  assert.match(execution.console, /Cannot initialize execution diagnostics/);
  assert.equal(f.uploaded.length, 1);
  const record = JSON.parse(String(f.uploaded[0].init.body));
  assert.equal(record.metadata.exitCode, 1);
  assert.match(record.metadata.output, /Cannot initialize execution diagnostics/);
});

test("an existing execution directory fails before Docker and remains untouched", async (t) => {
  const f = await fixture(t);
  const now = new Date("2026-12-27T13:00:00Z");
  const directory = join(f.directory, "data/runs/main-2026-12-27T13-00-00Z");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "launcher.log"), "existing run\n");
  await assert.rejects(runAdapter({ ...f.dependencies, scheduled: true, now }), { code: "EEXIST" });
  assert.equal(await readFile(join(directory, "launcher.log"), "utf8"), "existing run\n");
  assert.deepEqual(await readdir(directory), ["launcher.log"]);
  assert.equal(f.commands.length, 0);
  assert.equal(f.uploaded.length, 0);
});
