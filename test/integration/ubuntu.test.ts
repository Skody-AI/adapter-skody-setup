import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { $ } from "zx";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const deployment = "/opt/skody-adapter";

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
      'FROM node:22-bookworm-slim\nCOPY runner.mjs /runner.mjs\nENTRYPOINT ["node", "/runner.mjs"]\n'
    );

    // Always use the local daemon. The test container gets its own daemon and no host mounts.
    const docker = (...args: string[]) =>
      $({ quiet: true, nothrow: true })`docker --host unix:///var/run/docker.sock ${args}`;
    const inside = (...args: string[]) => docker("exec", name, ...args);
    const checked = async (...args: string[]) => {
      const result = await inside(...args);
      assert.equal(result.exitCode, 0, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
      return result.stdout.trim();
    };
    const put = async (path: string, content: string) => {
      const result = await $({
        quiet: true,
        nothrow: true,
        input: content,
      })`docker --host unix:///var/run/docker.sock exec -i ${name} sh -c 'cat > "$1"' sh ${path}`;
      assert.equal(result.exitCode, 0, result.stderr);
    };
    const read = (path: string) => checked("cat", path);
    const timezone = () => checked("timedatectl", "show", "--property=Timezone", "--value");
    const setControl = async (value: { wait?: boolean; remove?: string[]; checkFails?: boolean }) => {
      const path = `${deployment}/data/integration-control.json`;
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
    const launch = () => inside("runuser", "--user", "skody-adapter", "--", `${deployment}/adapter-skody-setup`, "run");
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
    const originalTimezone = await timezone();
    assert.notEqual(originalTimezone, "America/New_York", "exercise a fresh VM with a different timezone");
    const preview = await checked(
      "/fixture/setup",
      "--config",
      "/fixture/adapter.config.json",
      "--pull-policy",
      "never"
    );
    assert.match(preview, /Pending setup changes/);
    assert.match(preview, /Set VM timezone from .* to America\/New_York/);
    assert.match(preview, /Inspection only; no changes made/);
    assert.equal(await timezone(), originalTimezone, "inspection must not change the VM timezone");
    assert.notEqual(
      (await inside("test", "-e", deployment)).exitCode,
      0,
      "inspection must not create deployment files"
    );
    assert.equal((await inside("getent", "passwd", "skody-adapter")).exitCode, 2);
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
    assert.notEqual((await inside("test", "-e", "/etc/cron.d/skody-adapter")).exitCode, 0);
    assert.equal(await timezone(), originalTimezone);
    // Docker is now provisioned; build the local fixture before a successful setup check.
    await checked("docker", "build", "--tag", "skody-integration-runner:local", "/fixture/runner");
    await setControl({ checkFails: true });
    const failedCheck = await inside(...installArgs);
    await writeFile(join(temporary, "failed-check.log"), failedCheck.stdout + failedCheck.stderr);
    assert.notEqual(failedCheck.exitCode, 0);
    assert.match(failedCheck.stdout, /Fixture health check failed/, failedCheck.stderr);
    assert.notEqual((await inside("test", "-e", "/etc/cron.d/skody-adapter")).exitCode, 0);
    assert.equal(await timezone(), originalTimezone);
    await setControl({});
    const install = await inside(...installArgs);
    await writeFile(join(temporary, "install.log"), install.stdout + install.stderr);
    assert.equal(install.exitCode, 0, install.stdout + install.stderr);
    assert.match(install.stdout, /Runner health check passed/);
    console.log("Installation completed; checking service account, Docker and Compose.");
    assert.equal(await timezone(), "America/New_York");
    const uid = await checked("id", "--user", "skody-adapter");
    const gid = await checked("id", "--group", "skody-adapter");
    assert.notEqual(uid, "0");
    assert.notEqual(uid, gid, "exercise a primary GID that differs from the UID");
    assert.deepEqual(JSON.parse(await read(`${deployment}/data/integration-check.json`)), {
      uid: Number(uid),
      gid: Number(gid),
    });
    assert.match(await checked("id", "--name", "--groups", "skody-adapter"), /\bdocker\b/);
    for (const service of ["docker.service", "cron.service"]) {
      assert.equal(await checked("systemctl", "is-enabled", service), "enabled");
      assert.equal(await checked("systemctl", "is-active", service), "active");
    }
    await checked("runuser", "--user", "skody-adapter", "--", "docker", "info");
    await checked("runuser", "--user", "skody-adapter", "--", "docker", "compose", "version");
    for (const path of [".env", "config/adapter.config.json", "secrets/skody-api-key", "run.lock"]) {
      assert.equal(await checked("stat", "-c", "%u:%g:%a", `${deployment}/${path}`), `${uid}:${gid}:600`);
    }
    assert.equal(await checked("stat", "-c", "%u:%g:%a", `${deployment}/adapter-skody-setup`), "0:0:755");
    assert.match(await read(`${deployment}/cron.example`), /\* skody-adapter \/opt/);
    const scheduled = await read("/etc/cron.d/skody-adapter");
    assert.match(scheduled, /^0 0 31 2 \* skody-adapter /);
    assert.match(scheduled, /^0 0 31 2 .* --mode snapshot$/m);
    assert.match(scheduled, /^0 0 31 2 .* --mode delta$/m);
    assert.equal(await checked("stat", "-c", "%u:%g:%a", "/etc/cron.d/skody-adapter"), "0:0:644");
    assert.notEqual(
      (await inside("test", "-e", `${deployment}/data/runs`)).exitCode,
      0,
      "setup must not start a snapshot"
    );
    assert.match(await checked("/fixture/setup"), /No local setup changes needed/);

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
        assert.equal(await read("/etc/cron.d/skody-adapter"), scheduled);
      }
      const valid = await checked("/fixture/setup", "--schedule", "15 3 * * mon-fri");
      assert.match(valid, /Change cron schedule/);
      assert.equal(await read("/etc/cron.d/skody-adapter"), scheduled);
      const delta = await checked("/fixture/setup", "--delta-schedule", "*/10 * * * *");
      assert.match(delta, /Update delta cron schedule/);
      assert.equal(await read("/etc/cron.d/skody-adapter"), scheduled);
    });

    await t.test("real Compose launches non-root and both processes own the same log folder", async () => {
      await setControl({});
      const result = await launch();
      assert.equal(result.exitCode, 0, result.stdout + result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /Fixture container completed|\u001b/);
      const [id] = await ids();
      const info = JSON.parse(await read(`${deployment}/data/runs/${id}/fixture.json`));
      assert.deepEqual(info, { uid: Number(uid), gid: Number(gid) });
      for (const file of ["console.log", "diagnostics.ndjson", "fixture.json"]) {
        assert.equal(
          await checked("stat", "-c", "%u:%g:%a", `${deployment}/data/runs/${id}/${file}`),
          `${uid}:${gid}:600`
        );
      }
      assert.deepEqual(
        (await records(id)).map((record) => record.metadata.event),
        ["execution.finished", "launcher.finished"]
      );
    });

    await t.test("setup and interactive launcher forward colors while saved logs remain plain", async () => {
      const checkedColor = await inside("env", "FORCE_COLOR=1", "/fixture/setup", "--apply");
      assert.equal(checkedColor.exitCode, 0, checkedColor.stdout + checkedColor.stderr);
      assert.match(checkedColor.stdout, /\u001b\[34mFixture health check passed\.\u001b\[39m/);
      const checkedPlain = await inside("env", "NO_COLOR=1", "/fixture/setup", "--apply");
      assert.equal(checkedPlain.exitCode, 0, checkedPlain.stdout + checkedPlain.stderr);
      assert.doesNotMatch(checkedPlain.stdout + checkedPlain.stderr, /\u001b/);
      const before = new Set(await ids());
      const manual = await docker(
        "exec",
        "-t",
        name,
        "env",
        "FORCE_COLOR=1",
        "runuser",
        "--user",
        "skody-adapter",
        "--",
        `${deployment}/adapter-skody-setup`,
        "run"
      );
      assert.equal(manual.exitCode, 0, manual.stdout + manual.stderr);
      assert.match(manual.stdout, /\u001b\[34mFixture container completed\.\u001b\[39m/);
      const [id] = (await ids()).filter((value) => !before.has(value));
      assert.ok(id);
      const saved = await read(`${deployment}/data/runs/${id}/console.log`);
      assert.match(saved, /Fixture container completed/);
      assert.doesNotMatch(saved, /\u001b/);
      assert.doesNotMatch(await read(`${deployment}/data/runs/${id}/diagnostics.ndjson`), /\u001b/);
    });

    await t.test("overlap skips immediately while a real container is running", async () => {
      await checked("rm", "-f", `${deployment}/data/integration-ready`);
      await setControl({ wait: true });
      const active = launch();
      try {
        await until(
          "fixture container ready",
          async () => (await inside("test", "-f", `${deployment}/data/integration-ready`)).exitCode === 0
        );
        const activeId = await read(`${deployment}/data/integration-ready`);
        const skipped = await launch();
        assert.equal(skipped.exitCode, 75, skipped.stdout + skipped.stderr);
        const events = await Promise.all((await ids()).filter((id) => id !== activeId).map(records));
        assert.ok(events.flat().some((record) => record.metadata.event === "execution.skipped"));
      } finally {
        await setControl({});
        const finished = await active;
        assert.equal(finished.exitCode, 0, finished.stdout + finished.stderr);
      }
    });

    await t.test("a real Docker startup failure leaves structured diagnostics with service ownership", async () => {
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
        assert.equal(record.metadata.event, "launcher.error");
        assert.match(record.metadata.output, /missing-integration-runner|No such image/i);
        assert.equal(
          await checked("stat", "-c", "%u:%g:%a", `${deployment}/data/runs/${id}/diagnostics.ndjson`),
          `${uid}:${gid}:600`
        );
      } finally {
        await put(`${deployment}/.env`, env + "\n");
      }
    });

    await t.test("rerunning setup migrates old files without changing settings or the lock inode", async () => {
      const expired = await ids();
      const old = `${deployment}/data/runs/${expired[0]}`;
      await checked("chown", "--recursive", "0:0", old);
      const env = await read(`${deployment}/.env`);
      const lock = await checked("stat", "-c", "%i", `${deployment}/run.lock`);
      await put("/etc/cron.d/skody-adapter", scheduled.replace(" skody-adapter ", " root ") + "\n");
      await checked("chmod", "666", "/etc/cron.d/skody-adapter");
      await checked("chmod", "644", `${deployment}/secrets/skody-api-key`);
      const inspection = await checked("/fixture/setup");
      assert.match(inspection, /Repair ownership or permissions: .*secrets\/skody-api-key/);
      assert.match(inspection, /Run the cron job as skody-adapter, replacing root/);
      assert.match(await read("/etc/cron.d/skody-adapter"), / root /);
      assert.equal(await checked("stat", "-c", "%a", `${deployment}/secrets/skody-api-key`), "644");
      await checked("/fixture/setup", "--apply");
      assert.equal(await checked("stat", "-c", "%a", `${deployment}/secrets/skody-api-key`), "600");
      assert.equal(await read(`${deployment}/.env`), env);
      assert.equal(await read("/etc/cron.d/skody-adapter"), scheduled);
      assert.equal(await checked("stat", "-c", "%u:%g:%a", "/etc/cron.d/skody-adapter"), "0:0:644");
      assert.equal(await checked("stat", "-c", "%i", `${deployment}/run.lock`), lock);
      assert.equal(await checked("stat", "-c", "%u:%g", `${old}/console.log`), `${uid}:${gid}`);
      await setControl({ remove: expired });
      const cleaned = await launch();
      assert.equal(cleaned.exitCode, 0, cleaned.stdout + cleaned.stderr);
      assert.equal((await ids()).length, 1, "the container can remove old launcher-owned folders");
    });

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
      assert.equal(await timezone(), "America/New_York", "shop timezone persists after reboot");
      await setControl({});
      const result = await launch();
      assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    });

    await t.test("cron invokes the launcher as the non-login service account", async () => {
      const before = new Set(await ids());
      // Limit the hours to shop-local time, so a cron daemon still using UTC would not run.
      // Include the next hour in case this test crosses an hour boundary.
      const hour = Number(await checked("date", "+%H"));
      const localSchedule = `* ${hour},${(hour + 1) % 24} * * *`;
      const preview = await checked("/fixture/setup", "--snapshot-schedule", localSchedule);
      assert.match(preview, /Change cron schedule/);
      assert.equal(await read("/etc/cron.d/skody-adapter"), scheduled);
      await checked("/fixture/setup", "--snapshot-schedule", localSchedule, "--apply");
      assert.match(await read("/etc/cron.d/skody-adapter"), /^0 0 31 2 .* --mode delta$/m);
      try {
        await until(
          "scheduled snapshot",
          async () => {
            for (const id of await ids()) {
              if (before.has(id)) continue;
              const result = await inside("cat", `${deployment}/data/runs/${id}/diagnostics.ndjson`);
              if (result.exitCode === 0 && result.stdout.includes('"launcher.finished"')) return true;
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
      } finally {
        await checked("rm", "-f", "/etc/cron.d/skody-adapter");
      }
    });
  }
);
