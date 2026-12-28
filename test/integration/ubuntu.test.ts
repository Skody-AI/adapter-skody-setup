import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { $ } from "zx";
import { timezoneName } from "../../src/config.ts";
import { terminal } from "./terminal.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const deployment = "/opt/skody-adapter/instances/main";
const westDeployment = "/opt/skody-adapter/instances/west";

test(
  "standalone DNS probes exit at their deadline without leaving resolver work alive",
  { timeout: 60_000 },
  async (t) => {
    const name = `skody-setup-dns-${randomUUID()}`;
    const temporary = join(root, ".agent/temp/integration", name);
    await mkdir(temporary, { recursive: true });
    const script = join(temporary, "dns-deadline.mjs");
    await build({
      entryPoints: [join(root, "test/integration/dns-deadline.ts")],
      outfile: script,
      platform: "node",
      target: "node22",
      format: "esm",
      bundle: true,
      banner: {
        js: 'import { createRequire as __dnsFixtureRequire } from "node:module"; const require = __dnsFixtureRequire(import.meta.url);',
      },
    });
    const docker = (...args: string[]) =>
      $({ quiet: true, nothrow: true })`docker --host unix:///var/run/docker.sock ${args}`;
    t.after(() => docker("rm", "--force", name));
    const created = await docker(
      "create",
      "--name",
      name,
      "--network",
      "none",
      "--dns",
      "127.0.0.1",
      "--dns-option",
      "timeout:15",
      "--dns-option",
      "attempts:2",
      "--entrypoint",
      "node",
      "node:22-bookworm-slim",
      "/fixture/dns-deadline.mjs"
    );
    assert.equal(created.exitCode, 0, created.stderr);
    await copyFile(
      resolve(process.env.SETUP_TEST_EXE ?? join(root, `dist/adapter-skody-setup-linux-${process.arch}`)),
      join(temporary, "setup")
    );
    const copied = await docker("cp", temporary, `${name}:/fixture`);
    assert.equal(copied.exitCode, 0, copied.stderr);
    const result = await docker("start", "--attach", name);
    await writeFile(join(temporary, "result.log"), result.stdout + result.stderr);
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  }
);

test(
  "fresh Ubuntu installs Docker and runs snapshots under the service account",
  { timeout: 20 * 60_000 },
  async (t) => {
    const id = randomUUID();
    const name = `skody-setup-integration-${id}`;
    const image = `skody-setup-integration:${id}`;
    const temporary = join(root, ".agent/temp/integration", id);
    const fixture = join(temporary, "fixture");
    await mkdir(join(fixture, "runner"), { recursive: true });
    const executable = resolve(
      process.env.SETUP_TEST_EXE ?? join(root, `dist/adapter-skody-setup-linux-${process.arch}`)
    );
    await copyFile(executable, join(fixture, "setup"));
    await chmod(join(fixture, "setup"), 0o755);
    await copyFile(join(root, "templates/adapter.config.example.json"), join(fixture, "adapter.config.json"));
    await writeFile(join(fixture, "api-key"), "integration-fixture-key\n", { mode: 0o600 });
    await copyFile(join(root, "test/integration/Dockerfile"), join(temporary, "Dockerfile"));
    await build({
      entryPoints: [join(root, "test/integration/runner.ts")],
      outfile: join(fixture, "runner/runner.mjs"),
      platform: "node",
      target: "node22",
      format: "esm",
      bundle: true,
      // zx bundles CommonJS dependencies that load Node built-ins via require().
      banner: {
        js: 'import { createRequire as __fixtureCreateRequire } from "node:module"; const require = __fixtureCreateRequire(import.meta.url);',
      },
    });
    await writeFile(
      join(fixture, "runner/Dockerfile"),
      "FROM node:22-bookworm-slim\nRUN command -v flock\nCOPY runner.mjs /runner.mjs\nENTRYPOINT " +
        JSON.stringify([
          "sh",
          "-c",
          // Model the image contract: executions lock shared data; health checks are independent.
          // Canonical's container tests exercise the production entrypoint itself.
          'if [ "$1" = --check ]; then exec node /runner.mjs "$@"; fi; exec flock --exclusive --nonblock --conflict-exit-code 75 /data/runner.lock node /runner.mjs "$@"',
          "sh",
        ]) +
        "\n"
    );

    // Always use the local daemon. The test container gets its own daemon and no host mounts.
    const docker = (...args: string[]) =>
      $({ quiet: true, nothrow: true })`docker --host unix:///var/run/docker.sock ${args}`;
    const inside = (...args: string[]) => {
      const setupIndex = args.indexOf("/fixture/setup");
      if (setupIndex >= 0 && !args.includes("--instance")) args.splice(setupIndex + 1, 0, "--instance", "main");
      // Most tests use deliberately unroutable ERP/API fixtures. Dedicated preflight tests below omit --force.
      if (setupIndex >= 0 && !args.includes("--help") && !args.includes("--version") && !args.includes("--force"))
        args.push("--force");
      if (args.includes(deployment + "/adapter-skody-setup") && args.includes("run") && !args.includes("--instance"))
        args.push("--instance", "main");
      return docker("exec", name, ...args);
    };
    const checked = async (...args: string[]) => {
      const result = await inside(...args);
      assert.equal(result.exitCode, 0, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
      return result.stdout.trim();
    };
    const interactive = (label: string, args: string[], answers: Array<{ prompt: string; input: string }>) =>
      terminal({
        command: [
          "docker",
          "--host",
          "unix:///var/run/docker.sock",
          "exec",
          "-it",
          name,
          "/fixture/setup",
          "--force",
          ...args,
        ],
        answers,
        log: join(temporary, `${label}.log`),
      });
    const put = async (path: string, content: string) => {
      const result = await $({
        quiet: true,
        nothrow: true,
        input: content,
      })`docker --host unix:///var/run/docker.sock exec -i ${name} sh -c 'cat > "$1"' sh ${path}`;
      assert.equal(result.exitCode, 0, result.stderr);
    };
    const read = (path: string) => checked("cat", path);
    const timezone = async () => timezoneName(await checked("timedatectl", "show", "--property=Timezone", "--value"));
    const setControl = async (
      value: { wait?: boolean; remove?: string[]; checkFails?: boolean; runFails?: boolean },
      directory = deployment
    ) => {
      const path = `${directory}/data/integration-control.json`;
      // The running fixture must never read JSON while it is being rewritten.
      await put(`${path}.next`, JSON.stringify(value));
      await checked("chmod", "644", `${path}.next`);
      await checked("mv", `${path}.next`, path);
    };
    const ids = async () =>
      (
        await checked(
          "find",
          `${deployment}/data/runs`,
          "-mindepth",
          "1",
          "-maxdepth",
          "1",
          "-type",
          "d",
          "-printf",
          "%f\n"
        )
      )
        .split("\n")
        .filter(Boolean);
    const records = async (id: string) =>
      (await read(`${deployment}/data/runs/${id}/diagnostics.ndjson`)).split("\n").map((line) => JSON.parse(line));
    const pauseCron = async (directories = [deployment]) => {
      // Drain launchers, including ones still starting Docker, before manual assertions.
      // The final test exercises real cron.
      await checked("systemctl", "stop", "cron.service");
      for (const directory of directories) {
        const account = `skody-adapter-${directory.split("/").at(-1)}`;
        await until(
          "scheduled launchers finish",
          async () => (await inside("pgrep", "--uid", account, "--full", "adapter-skody-setup run")).exitCode === 1
        );
      }
    };
    const launch = () =>
      inside("runuser", "--user", "skody-adapter-main", "--", `${deployment}/adapter-skody-setup`, "run");
    const until = async (description: string, ready: () => Promise<boolean>, milliseconds = 30_000) => {
      const deadline = Date.now() + milliseconds;
      while (Date.now() < deadline) {
        if (await ready()) return;
        await pause(250);
      }
      assert.fail(`Timed out: ${description}`);
    };

    t.after(async () => {
      // Keep evidence on failure, but always remove this test's containers and image.
      try {
        for (const [file, result] of [
          ["container.log", await docker("logs", name)],
          ["journal.log", await inside("journalctl", "--boot", "--no-pager", "--lines=400")],
        ] as const)
          await writeFile(join(temporary, file), result.stdout + result.stderr);
        await docker("cp", `${name}:${deployment}/data/runs`, join(temporary, "runs"));
      } finally {
        await docker("rm", "--force", "--volumes", name);
        await docker("image", "rm", image);
      }
      console.log(`Integration artifacts: ${temporary}`);
    });

    const built = await docker("build", "--tag", image, temporary);
    await writeFile(join(temporary, "build.log"), built.stdout + built.stderr);
    assert.equal(built.exitCode, 0, built.stderr);
    const started = await docker(
      "run",
      "--detach",
      "--name",
      name,
      "--privileged",
      "--cgroupns=private",
      "--memory=2g",
      "--pids-limit=1024",
      "--tmpfs",
      "/run",
      "--tmpfs",
      "/run/lock",
      image
    );
    assert.equal(started.exitCode, 0, started.stderr);
    console.log("Ubuntu container started; waiting for systemd.");
    await until("systemd boot", async () => (await inside("test", "-d", "/run/systemd/system")).exitCode === 0);
    await until("system bus", async () => (await inside("test", "-S", "/run/dbus/system_bus_socket")).exitCode === 0);
    assert.equal((await inside("sh", "-c", "command -v docker")).exitCode, 127, "Docker must not be preinstalled");
    assert.notEqual((await inside("sh", "-c", "command -v node")).exitCode, 0, "Node must not be preinstalled");
    assert.notEqual((await inside("sh", "-c", "command -v bun")).exitCode, 0, "Bun must not be preinstalled");
    await checked("/fixture/setup", "--help");
    const unnamed = await docker("exec", name, "/fixture/setup", "--apply");
    assert.notEqual(unnamed.exitCode, 0);
    assert.match(unnamed.stderr, /--instance/);
    const originalTimezone = await timezone();
    assert.notEqual(originalTimezone, "America/New_York", "exercise a fresh VM with a different timezone");
    await t.test("fresh preflight checks reachable package endpoints without requiring Docker or curl", async () => {
      const result = await docker("exec", name, "/fixture/setup", "--instance", "main", "--pull-policy", "never");
      await writeFile(join(temporary, "connectivity-passed.log"), result.stdout + result.stderr);
      assert.equal(result.exitCode, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /REACHABLE Docker packages: download.docker.com:443.*TLS verified/);
      assert.match(result.stdout, /REACHABLE Runner registry: skodypublicacr.azurecr.us:443.*TLS verified/);
      assert.match(result.stdout, /REACHABLE GitHub releases: github.com:443.*TLS verified/);
      assert.match(
        result.stdout,
        /REACHABLE GitHub release assets: release-assets.githubusercontent.com:443.*TLS verified/
      );
      assert.match(result.stdout, /Connectivity preflight: PASSED/);
      assert.match(result.stdout, /ERP connectivity not checked/);
      assert.equal((await inside("sh", "-c", "command -v docker")).exitCode, 127);
      assert.notEqual((await inside("test", "-e", deployment)).exitCode, 0);
    });
    await t.test("both modes stop at failed registry or ERP connectivity without installing anything", async () => {
      for (const apply of [false, true]) {
        for (const endpoint of ["registry", "erp"]) {
          const args =
            endpoint === "registry"
              ? ["--image", "missing-preflight.invalid/runner:fixture"]
              : [
                  "--pull-policy",
                  "never",
                  "--config",
                  "/fixture/adapter.config.json",
                  "--api-key-file",
                  "/fixture/api-key",
                  "--skody-url",
                  "https://fixture.invalid",
                ];
          const result = await docker(
            "exec",
            name,
            "/fixture/setup",
            "--instance",
            "main",
            ...args,
            ...(apply ? ["--apply"] : [])
          );
          await writeFile(
            join(temporary, `connectivity-${endpoint}-${apply ? "apply" : "inspection"}.log`),
            result.stdout + result.stderr
          );
          assert.equal(result.exitCode, 1, result.stdout + result.stderr);
          assert.match(result.stderr, /Connectivity check failed; no setup changes applied/);
          assert.match(result.stdout, endpoint === "registry" ? /FAILED Runner registry/ : /FAILED ERP/);
          assert.doesNotMatch(
            result.stdout,
            /Install required packages|Prepare service account|Inspect host and plan changes/
          );
          assert.equal((await inside("sh", "-c", "command -v docker")).exitCode, 127);
          assert.equal((await inside("getent", "passwd", "skody-adapter-main")).exitCode, 2);
          assert.notEqual((await inside("test", "-e", deployment)).exitCode, 0);
        }
      }
    });
    const preview = await checked(
      "/fixture/setup",
      "--config",
      "/fixture/adapter.config.json",
      "--pull-policy",
      "never"
    );
    assert.match(preview, /Pending setup changes/);
    assert.match(preview, /Facility timezone: America\/New_York/);
    assert.match(preview, /Inspection only; no setup changes applied/);
    assert.match(preview, /Runner health check: SKIPPED/);
    await t.test("first terminal inspection validates the instance name without writing", async () => {
      const selected = await interactive(
        "terminal-first-inspection",
        ["--pull-policy", "never"],
        [
          { prompt: "New instance name (e.g. tenant-a): ", input: "../invalid\n" },
          { prompt: "New instance name (e.g. tenant-a): ", input: "main\n" },
        ]
      );
      assert.equal(selected.code, 0, selected.output);
      assert.match(selected.output, /Instance name must be/);
      assert.match(selected.output, /Inspection only; no setup changes applied/);
    });
    assert.equal(await timezone(), originalTimezone, "inspection must not change the VM timezone");
    assert.notEqual(
      (await inside("test", "-e", deployment)).exitCode,
      0,
      "inspection must not create deployment files"
    );
    assert.equal((await inside("getent", "passwd", "skody-adapter-main")).exitCode, 2);
    assert.equal((await inside("sh", "-c", "command -v docker")).exitCode, 127, "inspection must not install Docker");
    // Avoid nested overlay filesystems; this affects only the disposable daemon.
    await checked("mkdir", "-p", "/etc/docker");
    await put(
      "/etc/docker/daemon.json",
      JSON.stringify({ "storage-driver": "vfs", features: { "containerd-snapshotter": false } })
    );
    await checked("groupadd", "--system", "integration-reserved");

    console.log("Running the standalone installer with real package and service commands.");
    const installArgs = [
      "/fixture/setup",
      "--config",
      "/fixture/adapter.config.json",
      "--api-key-file",
      "/fixture/api-key",
      "--skody-url",
      "https://fixture.invalid",
      "--image",
      "skody-integration-runner:local",
      "--pull-policy",
      "never",
      // No scheduled execution during installation tests; the last test enables every-minute runs.
      "--schedule",
      "0 0 31 2 *",
      "--delta-schedule",
      "0 0 31 2 *",
      "--apply",
    ];
    const missingImage = await inside(...installArgs);
    await writeFile(join(temporary, "missing-image.log"), missingImage.stdout + missingImage.stderr);
    assert.notEqual(missingImage.exitCode, 0);
    assert.match(missingImage.stderr, /not present locally/);
    assert.notEqual((await inside("test", "-e", "/etc/cron.d/skody-adapter-main")).exitCode, 0);
    assert.equal(await timezone(), originalTimezone);
    // Docker is now provisioned; build the local fixture before a successful setup check.
    await checked("docker", "build", "--tag", "skody-integration-runner:local", "/fixture/runner");
    await setControl({ checkFails: true });
    const failedCheck = await inside(...installArgs);
    await writeFile(join(temporary, "failed-check.log"), failedCheck.stdout + failedCheck.stderr);
    assert.equal(failedCheck.exitCode, 0, failedCheck.stdout + failedCheck.stderr);
    assert.match(failedCheck.stdout, /Fixture health check failed/, failedCheck.stderr);
    assert.match(failedCheck.stdout, /Setup summary: COMPLETE WITH WARNINGS/);
    assert.match(failedCheck.stdout, /Connectivity preflight: FAILED \(continued with --force\)/);
    assert.match(failedCheck.stdout, /Runner health check: FAILED/);
    assert.doesNotMatch(failedCheck.stdout + failedCheck.stderr, /Setup failed:|Stopped during:/);
    assert.match(await read("/etc/cron.d/skody-adapter-main"), /--scheduled/);
    assert.equal(JSON.parse(await read(`${deployment}/schedule.json`)).snapshotSchedule, "0 0 31 2 *");
    assert.equal(await checked("systemctl", "is-active", "cron.service"), "active");
    assert.ok(
      failedCheck.stdout.indexOf("Setup complete") < failedCheck.stdout.indexOf("Fixture health check failed"),
      "local installation must finish before checking runner health"
    );
    assert.equal(await timezone(), originalTimezone);
    await setControl({});
    const install = await inside(...installArgs);
    await writeFile(join(temporary, "install.log"), install.stdout + install.stderr);
    assert.equal(install.exitCode, 0, install.stdout + install.stderr);
    assert.match(install.stdout, /Runner health check passed/);
    console.log("Installation completed; checking service account, Docker and Compose.");
    assert.equal(await timezone(), originalTimezone);
    const uid = await checked("id", "--user", "skody-adapter-main");
    const gid = await checked("id", "--group", "skody-adapter-main");
    assert.notEqual(uid, "0");
    assert.notEqual(uid, gid, "exercise a primary GID that differs from the UID");
    assert.deepEqual(JSON.parse(await read(`${deployment}/data/integration-check.json`)), {
      uid: Number(uid),
      gid: Number(gid),
    });
    assert.match(await checked("id", "--name", "--groups", "skody-adapter-main"), /\bdocker\b/);
    for (const service of ["docker.service", "cron.service"]) {
      assert.equal(await checked("systemctl", "is-enabled", service), "enabled");
      assert.equal(await checked("systemctl", "is-active", service), "active");
    }
    await checked("runuser", "--user", "skody-adapter-main", "--", "docker", "info");
    await checked("runuser", "--user", "skody-adapter-main", "--", "docker", "compose", "version");
    for (const path of [".env", "config/adapter.config.json", "secrets/skody-api-key"]) {
      assert.equal(await checked("stat", "-c", "%u:%g:%a", `${deployment}/${path}`), `${uid}:${gid}:600`);
    }
    assert.equal(await checked("stat", "-c", "%u:%g:%a", `${deployment}/adapter-skody-setup`), "0:0:755");
    assert.match(await read(`${deployment}/cron.example`), /\* skody-adapter-main \/opt/);
    const scheduled = await read("/etc/cron.d/skody-adapter-main");
    assert.equal(JSON.parse(await read(`${deployment}/schedule.json`)).snapshotSchedule, "0 0 31 2 *");
    assert.match(scheduled, /^\* \* \* \* \* .* --scheduled$/m);
    assert.equal(scheduled.split("\n").filter((line) => line.startsWith("* ")).length, 1);
    assert.equal(await checked("stat", "-c", "%u:%g:%a", "/etc/cron.d/skody-adapter-main"), "0:0:644");
    assert.match(await checked("/fixture/setup"), /No local setup changes needed/);
    await t.test("inspection checks installed health without changing setup or pulling images", async () => {
      const paths = [
        ".env",
        "config/adapter.config.json",
        "secrets/skody-api-key",
        "compose.yaml",
        "schedule.json",
        "adapter-skody-setup",
        "run.sh",
      ]
        .map((path) => `${deployment}/${path}`)
        .concat("/etc/cron.d/skody-adapter-main");
      // Inspection must use the installed image even when this channel normally pulls every time.
      const env = await read(`${deployment}/.env`);
      await checked("docker", "tag", "skody-integration-runner:local", "fixture.invalid/runner:inspection");
      await put(
        `${deployment}/.env`,
        env
          .replace("RUNNER_PULL_POLICY=never", "RUNNER_PULL_POLICY=always")
          .replace("skody-integration-runner:local", "fixture.invalid/runner:inspection") + "\n"
      );
      const installed = await checked("stat", "-c", "%n:%i:%u:%g:%a:%y:%z", ...paths);
      try {
        for (const checkFails of [true, false]) {
          await setControl({ checkFails });
          await checked("rm", "-f", `${deployment}/data/integration-check.json`);
          const inspection = await inside("/fixture/setup");
          await writeFile(
            join(temporary, `inspection-health-${checkFails ? "failed" : "passed"}.log`),
            inspection.stdout + inspection.stderr
          );
          assert.equal(inspection.exitCode, 0, inspection.stdout + inspection.stderr);
          assert.match(inspection.stdout, checkFails ? /INSPECTION WITH WARNINGS/ : /Setup summary: INSPECTION/);
          assert.match(inspection.stdout, checkFails ? /Runner health check: FAILED/ : /Runner health check: PASSED/);
          assert.doesNotMatch(
            inspection.stdout + inspection.stderr,
            /Pulling|pull access denied|Installation is complete/
          );
          assert.deepEqual(JSON.parse(await read(`${deployment}/data/integration-check.json`)), {
            uid: Number(uid),
            gid: Number(gid),
          });
          assert.equal(await checked("stat", "-c", "%n:%i:%u:%g:%a:%y:%z", ...paths), installed);
        }
      } finally {
        await put(`${deployment}/.env`, env + "\n");
        await setControl({});
      }
      assert.equal(await read(`${deployment}/.env`), env);
    });
    await t.test("setup and idle scheduled ticks leave no executions", async () => {
      await pauseCron();
      // Exercise the idle path regardless of whether installation crossed a cron minute.
      // The launcher leaves data/runs itself in place after removing its idle run directory.
      const idle = await inside(
        "runuser",
        "--user",
        "skody-adapter-main",
        "--",
        `${deployment}/adapter-skody-setup`,
        "run",
        "--scheduled"
      );
      assert.equal(idle.exitCode, 0, idle.stdout + idle.stderr);
      assert.equal(idle.stdout + idle.stderr, "");
      assert.deepEqual(await ids(), [], "setup and idle ticks must not retain execution directories");
      assert.equal(
        (await inside("test", "-e", `${deployment}/data/integration-ready`)).exitCode,
        1,
        "setup and idle ticks must not start a snapshot"
      );
    });
    await t.test("terminal setup completes its health check while a snapshot holds the runner lock", async () => {
      await pauseCron();
      await setControl({ wait: true });
      const active = launch();
      try {
        await until(
          "snapshot holds the data lock",
          async () => (await inside("test", "-f", `${deployment}/data/integration-ready`)).exitCode === 0
        );
        const selected = await interactive(
          "terminal-existing-instance",
          ["--apply"],
          [
            { prompt: "Instance number or name: ", input: "99\n" },
            { prompt: "Instance number or name: ", input: "1\n" },
          ]
        );
        assert.equal(selected.code, 0, selected.output);
        assert.match(selected.output, /Fixture health check passed/);
        assert.match(selected.output, /Runner health check passed/);
        assert.match(selected.output, /Setup complete/);
        assert.doesNotMatch(selected.output, /SQL Server hostname:/);
        assert.equal(await read("/etc/cron.d/skody-adapter-main"), scheduled);
        const locked = await inside(
          "flock",
          "--exclusive",
          "--nonblock",
          "--conflict-exit-code",
          "75",
          `${deployment}/data/runner.lock`,
          "true"
        );
        assert.equal(locked.exitCode, 75, "the snapshot still owns the lock after setup's check finishes");
      } finally {
        await setControl({});
        const finished = await active;
        assert.equal(finished.exitCode, 0, finished.stdout + finished.stderr);
        await pauseCron();
      }
    });

    await t.test("two tenant instances keep credentials, projects, identities and locks separate", async () => {
      const mainPaths = [".env", "config/adapter.config.json", "secrets/skody-api-key", "schedule.json"];
      const before = await Promise.all(mainPaths.map((path) => read(`${deployment}/${path}`)));
      const config = JSON.parse(await read("/fixture/adapter.config.json"));
      config.IANA_TIMEZONE = "America/Los_Angeles";
      config.ERP_CONNECTION.database = "west-database";
      config.fixtureTenant = "https://west.invalid";
      config.fixtureKey = "west-fixture-key";
      await put("/fixture/west.json", JSON.stringify(config));
      await put("/fixture/west-key", "west-fixture-key\n");
      await checked("mkdir", "-p", `${westDeployment}/data`);
      await setControl({}, westDeployment);
      await checked(
        "/fixture/setup",
        "--instance",
        "west",
        "--config",
        "/fixture/west.json",
        "--api-key-file",
        "/fixture/west-key",
        "--skody-url",
        "https://west.invalid",
        "--image",
        "skody-integration-runner:local",
        "--pull-policy",
        "never",
        "--snapshot-schedule",
        "0 0 31 2 *",
        "--delta-schedule",
        "0 0 31 2 *",
        "--apply"
      );
      assert.equal(await timezone(), originalTimezone);
      assert.equal(JSON.parse(await read(`${westDeployment}/schedule.json`)).timezone, "America/Los_Angeles");
      assert.notEqual(await checked("id", "--user", "skody-adapter-west"), uid);
      assert.match(await read(`${westDeployment}/compose.yaml`), /^name: skody-adapter-west/m);
      assert.match(await read(`${deployment}/compose.yaml`), /^name: skody-adapter-main/m);
      assert.notEqual(
        (await inside("runuser", "--user", "skody-adapter-west", "--", "cat", `${deployment}/secrets/skody-api-key`))
          .exitCode,
        0
      );
      assert.deepEqual(await Promise.all(mainPaths.map((path) => read(`${deployment}/${path}`))), before);
      assert.equal(await read("/etc/cron.d/skody-adapter-main"), scheduled);
      await checked("/fixture/setup", "--instance", "west", "--apply");
      assert.deepEqual(await Promise.all(mainPaths.map((path) => read(`${deployment}/${path}`))), before);

      await checked("rm", "-f", `${deployment}/data/integration-ready`);
      await setControl({ wait: true });
      await setControl({ wait: true }, westDeployment);
      await pauseCron([deployment, westDeployment]);
      const mainRun = launch();
      const westRun = inside("runuser", "--user", "skody-adapter-west", "--", `${westDeployment}/run.sh`);
      try {
        await until(
          "both instance containers active",
          async () =>
            (await inside("test", "-f", `${deployment}/data/integration-ready`)).exitCode === 0 &&
            (await inside("test", "-f", `${westDeployment}/data/integration-ready`)).exitCode === 0
        );
        const projects = await checked("docker", "ps", "--format", '{{.Label "com.docker.compose.project"}}');
        assert.ok(projects.split("\n").includes("skody-adapter-main"));
        assert.ok(projects.split("\n").includes("skody-adapter-west"));
      } finally {
        await setControl({});
        await setControl({}, westDeployment);
        for (const result of await Promise.all([mainRun, westRun]))
          assert.equal(result.exitCode, 0, result.stdout + result.stderr);
      }
      const westId = await read(`${westDeployment}/data/integration-ready`);
      assert.deepEqual(JSON.parse(await read(`${westDeployment}/data/runs/${westId}/tenant.json`)), {
        tenant: "https://west.invalid",
        database: "west-database",
      });
      assert.notEqual((await inside("test", "-d", `${deployment}/data/runs/${westId}`)).exitCode, 0);
    });

    await t.test(
      "terminal setup adds an instance with hidden secrets, supports reruns and cancels cleanly",
      async () => {
        const existingPaths = [deployment, westDeployment].flatMap((directory) =>
          [".env", "config/adapter.config.json", "secrets/skody-api-key", "schedule.json"].map(
            (path) => `${directory}/${path}`
          )
        );
        const before = await Promise.all(existingPaths.map(read));
        const added = await interactive(
          "terminal-new-instance",
          [
            "--apply",
            "--image",
            "skody-integration-runner:local",
            "--pull-policy",
            "never",
            "--snapshot-schedule",
            "0 0 31 2 *",
            "--delta-schedule",
            "0 0 31 2 *",
          ],
          [
            { prompt: "Instance number or name: ", input: "3\n" },
            { prompt: "New instance name (e.g. tenant-a): ", input: "main\n" },
            { prompt: "New instance name (e.g. tenant-a): ", input: "prompted\n" },
            { prompt: "Enter a number or a full IANA timezone (e.g. Europe/London): ", input: "4\n" },
            { prompt: "SQL Server hostname: ", input: "prompted.invalid\n" },
            { prompt: "SQL Server port [1433]: ", input: "\n" },
            { prompt: "SQL database: ", input: "prompted-database\n" },
            { prompt: "Choose 1 or 2: ", input: "1\n" },
            { prompt: "SQL login username: ", input: "fixture-user\n" },
            { prompt: "SQL password (hidden): ", input: "prompted-sql-secret\n" },
            { prompt: "Skody integration API key (hidden): ", input: "integration-fixture-key\n" },
            { prompt: "Skody tenant base URL (with https://): ", input: "https://fixture.invalid\n" },
          ]
        );
        assert.equal(added.code, 0, added.output);
        assert.match(added.output, /already exists/);
        assert.match(added.output, /Runner health check passed/);
        assert.match(added.output, /Setup complete/);
        assert.doesNotMatch(added.output, /prompted-sql-secret|integration-fixture-key/);
        const prompted = "/opt/skody-adapter/instances/prompted";
        const config = JSON.parse(await read(`${prompted}/config/adapter.config.json`));
        assert.equal(config.IANA_TIMEZONE, "America/Los_Angeles");
        assert.equal(config.ERP_CONNECTION.database, "prompted-database");
        assert.equal(config.ERP_CONNECTION.port, 1433);
        assert.equal(config.ERP_CONNECTION.auth.password, "prompted-sql-secret");
        assert.equal(config.ERP_CONNECTION.auth.type, "sql-credentials");
        assert.equal(config.ERP_CONNECTION.auth.domain, undefined);
        assert.equal(await read(`${prompted}/secrets/skody-api-key`), "integration-fixture-key");
        assert.equal(await timezone(), originalTimezone);
        const rerun = await interactive(
          "terminal-rerun",
          ["--apply"],
          [{ prompt: "Instance number or name: ", input: "prompted\n" }]
        );
        assert.equal(rerun.code, 0, rerun.output);
        assert.match(rerun.output, /Setup complete/);
        assert.doesNotMatch(rerun.output, /SQL Server hostname:|SQL password \(hidden\):/);
        const cancelled = await interactive(
          "terminal-cancel",
          ["--apply"],
          [
            { prompt: "Instance number or name: ", input: "4\n" },
            { prompt: "New instance name (e.g. tenant-a): ", input: "\x03" },
          ]
        );
        assert.equal(cancelled.code, 1, cancelled.output);
        assert.match(cancelled.output, /Setup cancelled/);
        assert.equal(await checked("ls", "/opt/skody-adapter/instances"), "main\nprompted\nwest");
        assert.deepEqual(await Promise.all(existingPaths.map(read)), before);
      }
    );

    await t.test("cron validation rejects invalid schedules without changing the installed job", async () => {
      for (const schedule of [
        "61 * * * *",
        "0 25 * * *",
        "*/0 * * * *",
        "* * * * fro",
        "@invalid",
        "# * * * *",
        "FOO=bar * * * *",
      ]) {
        const result = await inside("/fixture/setup", "--schedule", schedule);
        assert.notEqual(result.exitCode, 0, schedule);
        assert.equal(await read("/etc/cron.d/skody-adapter-main"), scheduled);
      }
      const valid = await checked("/fixture/setup", "--schedule", "15 3 * * mon-fri");
      assert.match(valid, /Update instance scheduling/);
      assert.equal(await read("/etc/cron.d/skody-adapter-main"), scheduled);
      const delta = await checked("/fixture/setup", "--delta-schedule", "*/10 * * * *");
      assert.match(delta, /Update instance scheduling/);
      assert.equal(await read("/etc/cron.d/skody-adapter-main"), scheduled);
    });

    await t.test("real Compose launches non-root into the launcher-owned directory", async () => {
      await pauseCron();
      await setControl({});
      const result = await launch();
      assert.equal(result.exitCode, 0, result.stdout + result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /Fixture container completed|\u001b/);
      const id = await read(`${deployment}/data/integration-ready`);
      const info = JSON.parse(await read(`${deployment}/data/runs/${id}/fixture.json`));
      assert.deepEqual(info, { uid: Number(uid), gid: Number(gid) });
      for (const file of ["console.log", "launcher.log", "diagnostics.ndjson", "fixture.json"]) {
        assert.equal(
          await checked("stat", "-c", "%u:%g:%a", `${deployment}/data/runs/${id}/${file}`),
          `${uid}:${gid}:600`
        );
      }
      assert.match(await read(`${deployment}/data/runs/${id}/launcher.log`), /Fixture container completed/);
      assert.deepEqual(
        (await records(id)).map((record) => record.metadata.event),
        ["execution.finished"]
      );
      assert.equal((await inside("test", "-e", `${deployment}/data/.launcher`)).exitCode, 1);
    });

    await t.test(
      "Compose propagates recorded failure 77 and the launcher returns 1 without a duplicate report",
      async () => {
        await pauseCron();
        await setControl({ runFails: true });
        const result = await launch();
        assert.equal(result.exitCode, 1, result.stdout + result.stderr);
        const id = await read(`${deployment}/data/integration-ready`);
        const saved = await records(id);
        assert.equal(saved.length, 1);
        assert.equal(saved[0].message, "Fixture failed");
        assert.equal(saved[0].metadata.exitCode, 1);
        assert.match(await read(`${deployment}/data/runs/${id}/launcher.log`), /Fixture container completed/);
        await setControl({});
      }
    );

    await t.test("setup and interactive launcher forward colors while saved logs remain plain", async () => {
      const checkedColor = await inside("env", "FORCE_COLOR=1", "/fixture/setup", "--apply");
      assert.equal(checkedColor.exitCode, 0, checkedColor.stdout + checkedColor.stderr);
      assert.match(checkedColor.stdout, /\u001b\[34mFixture health check passed\.\u001b\[39m/);
      const checkedPlain = await inside("env", "NO_COLOR=1", "/fixture/setup", "--apply");
      assert.equal(checkedPlain.exitCode, 0, checkedPlain.stdout + checkedPlain.stderr);
      assert.doesNotMatch(checkedPlain.stdout + checkedPlain.stderr, /\u001b/);
      await pauseCron();
      const before = new Set(await ids());
      const manual = await docker(
        "exec",
        "-t",
        name,
        "env",
        "FORCE_COLOR=1",
        "runuser",
        "--user",
        "skody-adapter-main",
        "--",
        `${deployment}/adapter-skody-setup`,
        "run",
        "--instance",
        "main"
      );
      assert.equal(manual.exitCode, 0, manual.stdout + manual.stderr);
      assert.match(manual.stdout, /\u001b\[34mFixture container completed\.\u001b\[39m/);
      const [id] = (await ids()).filter((value) => !before.has(value));
      assert.ok(id);
      const saved = await read(`${deployment}/data/runs/${id}/console.log`);
      assert.match(saved, /Fixture container completed/);
      assert.doesNotMatch(saved, /\u001b/);
      const captured = await read(`${deployment}/data/runs/${id}/launcher.log`);
      assert.match(captured, /Fixture container completed/);
      assert.doesNotMatch(captured, /\u001b/);
      assert.doesNotMatch(await read(`${deployment}/data/runs/${id}/diagnostics.ndjson`), /\u001b/);
    });

    await t.test("the container rejects overlapping executions while scheduled overlap stays quiet", async () => {
      await checked("rm", "-f", `${deployment}/data/integration-ready`);
      await setControl({ wait: true });
      const active = launch();
      try {
        await until(
          "fixture container ready",
          async () => (await inside("test", "-f", `${deployment}/data/integration-ready`)).exitCode === 0
        );
        const skipped = await launch();
        assert.equal(skipped.exitCode, 75, skipped.stdout + skipped.stderr);
        const scheduledOverlap = await inside(
          "runuser",
          "--user",
          "skody-adapter-main",
          "--",
          `${deployment}/adapter-skody-setup`,
          "run",
          "--scheduled"
        );
        assert.equal(scheduledOverlap.exitCode, 0, scheduledOverlap.stdout + scheduledOverlap.stderr);
        assert.equal(scheduledOverlap.stdout + scheduledOverlap.stderr, "");
      } finally {
        await setControl({});
        const finished = await active;
        assert.equal(finished.exitCode, 0, finished.stdout + finished.stderr);
      }
      // Same-second invocations may share an ID. Read after the fixture finishes writing its logs.
      const events = await Promise.all((await ids()).map(records));
      assert.ok(events.flat().some((record) => record.metadata.event === "execution.skipped"));
    });

    await t.test("a real Docker startup failure leaves structured diagnostics with service ownership", async () => {
      await pauseCron();
      const before = new Set(await ids());
      const env = await read(`${deployment}/.env`);
      await put(
        `${deployment}/.env`,
        env.replace("skody-integration-runner:local", "missing-integration-runner:local") + "\n"
      );
      try {
        const failed = await launch();
        assert.notEqual(failed.exitCode, 0);
        const id = (await ids()).find((id) => !before.has(id))!;
        const [record] = await records(id);
        assert.equal(record.metadata.event, "execution.finished");
        assert.ok(record.metadata.exitCode > 0);
        assert.match(record.metadata.output, /missing-integration-runner|No such image/i);
        assert.equal(
          await checked("stat", "-c", "%u:%g:%a", `${deployment}/data/runs/${id}/diagnostics.ndjson`),
          `${uid}:${gid}:600`
        );
      } finally {
        await put(`${deployment}/.env`, env + "\n");
      }
    });

    await t.test(
      "rerunning setup migrates old files without changing settings or the container lock inode",
      async () => {
        const expired = await ids();
        const old = `${deployment}/data/runs/${expired[0]}`;
        await checked("chown", "--recursive", "0:0", old);
        const env = await read(`${deployment}/.env`);
        const lock = await checked("stat", "-c", "%i", `${deployment}/data/runner.lock`);
        await put("/etc/cron.d/skody-adapter-main", scheduled.replace(" skody-adapter-main ", " root ") + "\n");
        await checked("chmod", "666", "/etc/cron.d/skody-adapter-main");
        await checked("chmod", "644", `${deployment}/secrets/skody-api-key`);
        const inspection = await checked("/fixture/setup");
        assert.match(inspection, /Repair ownership or permissions: .*secrets\/skody-api-key/);
        assert.match(inspection, /Update instance scheduling/);
        assert.match(await read("/etc/cron.d/skody-adapter-main"), / root /);
        assert.equal(await checked("stat", "-c", "%a", `${deployment}/secrets/skody-api-key`), "644");
        await checked("/fixture/setup", "--apply");
        assert.equal(await checked("stat", "-c", "%a", `${deployment}/secrets/skody-api-key`), "600");
        assert.equal(await read(`${deployment}/.env`), env);
        assert.equal(await read("/etc/cron.d/skody-adapter-main"), scheduled);
        assert.equal(await checked("stat", "-c", "%u:%g:%a", "/etc/cron.d/skody-adapter-main"), "0:0:644");
        assert.equal(await checked("stat", "-c", "%i", `${deployment}/data/runner.lock`), lock);
        assert.equal(await checked("stat", "-c", "%u:%g", `${old}/diagnostics.ndjson`), `${uid}:${gid}`);
        await setControl({ remove: expired });
        await pauseCron();
        const cleaned = await launch();
        assert.equal(cleaned.exitCode, 0, cleaned.stdout + cleaned.stderr);
        assert.equal((await ids()).length, 1, "the container can remove old launcher-owned folders");
        await setControl({});
      }
    );

    await t.test("Docker and cron start after restarting the Ubuntu container", async () => {
      const restarted = await docker("restart", "--time=30", name);
      assert.equal(restarted.exitCode, 0, restarted.stderr);
      await until(
        "services after reboot",
        async () => {
          const state = await inside("systemctl", "is-active", "docker.service", "cron.service");
          return state.exitCode === 0 && state.stdout.trim() === "active\nactive";
        },
        60_000
      );
      assert.equal(await timezone(), originalTimezone, "host timezone remains unchanged after reboot");
      await pauseCron();
      await setControl({});
      const result = await launch();
      assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    });

    await t.test("cron invokes the launcher as the non-login service account", async () => {
      const before = new Set(await ids());
      // Verify setup passes facility settings to the image while cron remains a minute tick.
      // The fixture validates the mount; canonical's tests cover real wall-clock decisions.
      const hour = Number(await checked("env", "TZ=America/New_York", "date", "+%H"));
      const localSchedule = `* ${hour},${(hour + 1) % 24} * * *`;
      const preview = await checked("/fixture/setup", "--snapshot-schedule", localSchedule);
      assert.match(preview, /Update instance scheduling/);
      assert.equal(await read("/etc/cron.d/skody-adapter-main"), scheduled);
      await checked("/fixture/setup", "--snapshot-schedule", localSchedule, "--apply");
      assert.match(await read("/etc/cron.d/skody-adapter-main"), /^\* \* \* \* \* .* --scheduled$/m);
      const westHour = Number(await checked("env", "TZ=America/Los_Angeles", "date", "+%H"));
      const previousWest = await read(`${westDeployment}/data/integration-ready`);
      await checked(
        "/fixture/setup",
        "--instance",
        "west",
        "--snapshot-schedule",
        `* ${westHour},${(westHour + 1) % 24} * * *`,
        "--apply"
      );
      try {
        await until(
          "scheduled snapshot",
          async () => {
            for (const id of await ids()) {
              if (before.has(id)) continue;
              const result = await inside("cat", `${deployment}/data/runs/${id}/diagnostics.ndjson`);
              if (result.exitCode === 0 && result.stdout.includes('"execution.finished"')) return true;
            }
            return false;
          },
          90_000
        );
        const id = (await ids()).find((id) => !before.has(id))!;
        assert.deepEqual(JSON.parse(await read(`${deployment}/data/runs/${id}/fixture.json`)), {
          uid: Number(uid),
          gid: Number(gid),
        });
        await until(
          "west facility schedule",
          async () => {
            const westId = await read(`${westDeployment}/data/integration-ready`);
            if (westId === previousWest) return false;
            const result = await inside("cat", `${westDeployment}/data/runs/${westId}/diagnostics.ndjson`);
            return result.exitCode === 0 && result.stdout.includes('"execution.finished"');
          },
          90_000
        );
        assert.equal(await timezone(), originalTimezone);
      } finally {
        await checked("rm", "-f", "/etc/cron.d/skody-adapter-main");
        await checked("rm", "-f", "/etc/cron.d/skody-adapter-west");
      }
    });
  }
);
