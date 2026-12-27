import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { runAdapter } from "../src/launcher.ts";
import { launch, type Launch } from "../src/launcher-process.ts";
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
  const state = { pullCode: 0, runCode: 0, finished: false, uploadFails: false, output: "Docker output\n" };
  const execute: Launch = async (args, options) => {
    // Use the real Linux lock, but never contact Docker or a registry in these tests.
    if (args[0] === "flock") return launch(args, options);
    commands.push({ args, env: { ...options.env } });
    writeSync(options.consoleFd, state.output);
    if (args.includes("pull")) return state.pullCode;
    if (state.finished)
      await writeFile(
        join(directory, "data/runs", options.env.RUNNER_EXECUTION_ID!, "diagnostics.ndjson"),
        '{"metadata":{"event":"execution.finished"}}\n'
      );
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
    const ids = await readdir(join(directory, "data/runs"));
    return Promise.all(
      ids.map(async (id) => ({
        id,
        console: await readFile(join(directory, "data/runs", id, "console.log"), "utf8"),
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

test("successful runs report one brief launcher record and retain raw console output locally", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run(), 0);
  assert.equal(await f.run(), 0);
  assert.equal(f.commands.length, 2);
  assert.ok(
    f.commands.every(({ args }) =>
      args
        .join(" ")
        .endsWith(
          `run --rm --no-deps --pull never -T ${runnerColorArgs(f.dependencies.env).join(" ")} adapter --mode snapshot`
        )
    )
  );
  assert.notEqual(f.commands[0].env.RUNNER_EXECUTION_ID, f.commands[1].env.RUNNER_EXECUTION_ID);
  for (const execution of await f.records()) {
    assert.match(execution.console, /Docker output/);
    assert.equal(execution.records.length, 1);
    const [record] = execution.records;
    assert.equal(record.level, "info");
    assert.equal(record.metadata.event, "launcher.finished");
    assert.equal(record.metadata.executionId, execution.id);
    assert.equal(record.metadata.mode, "snapshot");
    assert.equal(record.metadata.launcherExitCode, 0);
    assert.ok(record.metadata.duration >= 0);
    assert.equal(record.metadata.output, undefined, "ordinary console lines do not become NDJSON records");
    assert.equal(record.metadata.error, undefined);
    assert.equal(record.metadata.truncated, undefined);
    assert.equal(execution.console.match(/Snapshot launcher completed\./g)?.length, 1);
    assert.equal((await stat(join(f.directory, "data/runs", execution.id, "console.log"))).mode & 0o777, 0o600);
    for (const name of ["", "console.log", "diagnostics.ndjson"]) {
      const info = await stat(join(f.directory, "data/runs", execution.id, name));
      assert.equal(info.uid, process.getuid!());
      assert.equal(info.gid, process.getgid!());
    }
  }
  assert.equal(f.uploaded.length, 2);
  assert.ok(f.uploaded.every(({ init }) => !String(init.body).includes("Docker output")));
});

test("explicit snapshot mode reaches the container unchanged", async (t) => {
  const f = await fixture(t);
  assert.equal(await runAdapter({ ...f.dependencies, mode: "snapshot" }), 0);
  assert.deepEqual(f.commands[0].args.slice(-3), ["adapter", "--mode", "snapshot"]);
});

test("scheduled checks do nothing until due and claim each local minute only once", async (t) => {
  const f = await fixture(t);
  await writeFile(
    join(f.directory, "schedule.json"),
    JSON.stringify({
      version: 1,
      timezone: "America/New_York",
      snapshotSchedule: "0 1 * * *",
      deltaSchedule: "5,25,45 * * * *",
    })
  );
  assert.equal(await runAdapter({ ...f.dependencies, scheduled: true, now: new Date("2026-12-27T05:00:00Z") }), 0);
  await assert.rejects(stat(join(f.directory, "data")), { code: "ENOENT" });
  assert.equal(f.commands.length, 0);
  assert.equal(f.uploaded.length, 0);
  const due = { ...f.dependencies, scheduled: true, now: new Date("2026-12-27T06:00:00Z") };
  assert.equal(await runAdapter(due), 0);
  assert.equal(await runAdapter(due), 0);
  assert.equal(f.commands.length, 1);
  assert.equal(f.uploaded.length, 1);
});

test("delta mode reaches the container, which owns the API enablement check", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.directory, ".env"), "SKODY_URL=https://file.invalid\nRUNNER_PULL_POLICY=always\n");
  assert.equal(await runAdapter({ ...f.dependencies, mode: "delta" }), 0);
  assert.equal(f.commands.length, 2);
  assert.deepEqual(f.commands[1].args.slice(-3), ["adapter", "--mode", "delta"]);
  const [record] = (await f.records())[0].records;
  assert.match(record.message, /Delta launcher completed/);
  assert.equal(record.metadata.mode, "delta");
  assert.equal(record.metadata.event, "launcher.finished");
  assert.equal(f.uploaded.length, 1);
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

test("pulls once before running, with one lock, execution ID and Docker configuration", async (t) => {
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
    assert.equal(f.uploaded.length, 1);
  });

test("invalid policy stops before Docker with the existing usage exit code", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.directory, ".env"), "SKODY_URL=https://file.invalid\nRUNNER_PULL_POLICY=invalid\n");
  assert.equal(await f.run(), 2);
  assert.equal(f.commands.length, 0);
});

test("an actual overlapping invocation skips during pull without touching Docker", async (t) => {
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
  f.dependencies.launch = async (args, options) => {
    if (args.includes("pull")) {
      entered();
      await blocked;
    }
    return execute(args, options);
  };
  const active = f.run();
  try {
    await enteredPull;
    assert.equal(await runAdapter({ ...f.dependencies, mode: "delta" }), 75);
    assert.equal(f.commands.length, 0);
    const skipped = (await f.records()).flatMap((execution) => execution.records);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].metadata.event, "execution.skipped");
    assert.equal(skipped[0].metadata.output, undefined);
    assert.equal(skipped[0].metadata.truncated, undefined);
  } finally {
    unblock();
    assert.equal(await active, 0);
  }
  assert.equal(await f.run(), 0, "lock is released after the first invocation");
});

test("Docker failure retains bounded startup evidence and the original exit code", async (t) => {
  const f = await fixture(t);
  f.state.runCode = 23;
  f.state.output = "\t".repeat(15000) + 'quoted "error"\n雪\n\u001b[31mred\u001b[0m';
  assert.equal(await f.run(), 23);
  const [execution] = await f.records();
  const record = execution.records[0];
  assert.equal(record.metadata.event, "launcher.error");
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

test("launcher success leaves the runner's terminal event intact", async (t) => {
  const f = await fixture(t);
  f.state.finished = true;
  assert.equal(await f.run(), 0);
  const [execution] = await f.records();
  assert.deepEqual(
    execution.records.map((record) => record.metadata.event),
    ["execution.finished", "launcher.finished"]
  );
  assert.equal(JSON.parse(String(f.uploaded[0].init.body)).metadata.event, "launcher.finished");
});

test("a runner's terminal record prevents duplicate startup diagnostics", async (t) => {
  const f = await fixture(t);
  f.state.runCode = 1;
  f.state.finished = true;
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

test("upload failure leaves the brief success record locally and preserves success", async (t) => {
  const f = await fixture(t);
  f.state.uploadFails = true;
  assert.equal(await f.run(), 0);
  const [execution] = await f.records();
  assert.equal(execution.records.length, 1);
  assert.equal(execution.records[0].metadata.event, "launcher.finished");
  assert.match(execution.console, /upload was unavailable/);
  assert.equal(f.uploaded.length, 1, "an upload warning does not trigger another upload");
});

for (const code of [0, 23])
  test(`an unwritable diagnostic file preserves command exit ${code}`, async (t) => {
    const f = await fixture(t);
    f.state.runCode = code;
    const execute = f.dependencies.launch;
    f.dependencies.launch = async (args, options) => {
      if (args.includes("run"))
        await mkdir(join(f.directory, "data/runs", options.env.RUNNER_EXECUTION_ID!, "diagnostics.ndjson"));
      return execute(args, options);
    };
    assert.equal(await f.run(), code);
    const [execution] = await f.records();
    assert.match(execution.console, /Cannot write launcher diagnostics/);
    assert.equal(f.uploaded.length, 0);
  });

test("lock initialization failure retains the original structured error before Docker starts", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.directory, "run.lock"));
  assert.equal(await f.run(), 1);
  assert.equal(f.commands.length, 0);
  const record = (await f.records())[0].records[0];
  assert.equal(record.metadata.event, "execution.finished");
  assert.equal(record.metadata["error_exception.code"], "EISDIR");
});
