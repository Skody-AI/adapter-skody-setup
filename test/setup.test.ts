import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setup } from "../src/setup.ts";
import type { Options } from "../src/setup.ts";
import type { Run } from "../src/host.ts";
import { loadTemplates, renderTemplates } from "../src/templates.ts";
import { runnerColorArgs } from "../src/console-color.ts";
import type { Endpoint } from "../src/connectivity.ts";

const temporary = resolve(".agent/temp/tests");
await mkdir(temporary, { recursive: true });
const templates = renderTemplates(await loadTemplates(), "main");

function remoteOptions(f: Awaited<ReturnType<typeof fixture>>): Options {
  return {
    ...f.options,
    image: "private.azurecr.us/canonical/runner:stable",
    pullPolicy: "always",
    registryUsername: "install-01",
    registryPasswordFile: f.password,
  };
}

async function fixture() {
  const root = await mkdtemp(join(temporary, "setup-"));
  const directory = join(root, "deployment");
  const source = join(root, "input.json");
  const key = join(root, "key");
  const password = join(root, "registry-password");
  const executable = join(root, "setup-executable");
  await writeFile(executable, "fixture executable", { mode: 0o755 });
  const config = JSON.parse(templates["adapter.config.example.json"]);
  config.ERP_CONNECTION.auth.password = "secret-sql-password";
  await writeFile(source, JSON.stringify(config), { mode: 0o600 });
  await writeFile(key, "secret-api-key\n", { mode: 0o600 });
  await writeFile(password, "secret-registry-password\n", { mode: 0o600 });
  const commands: string[][] = [];
  const logs: string[] = [];
  const inputs: Array<string | undefined> = [];
  const probes: Endpoint[] = [];
  let installs = 0;
  let accountExists = false;
  const state = { timezone: "UTC", timezoneFails: false };
  const run: Run = async (args, options) => {
    commands.push(args);
    if (args[0] === "runuser") args = args.slice(4);
    if (args[0] === "getent") return { code: accountExists ? 0 : 2, stdout: "" };
    if (args[0] === "useradd") accountExists = true;
    if (args[0] === "systemctl") return { code: 0, stdout: args[1] === "is-enabled" ? "enabled" : "active" };
    if (args[0] === "timedatectl") {
      if (args[1] === "show") return { code: 0, stdout: state.timezone };
      if (state.timezoneFails) return { code: 1, stdout: "" };
      state.timezone = args[2];
      return { code: 0, stdout: "" };
    }
    if (args[0] === "id" && args[1] === "--groups") return { code: 0, stdout: "skody-adapter-main docker" };
    if (args[0] === "id")
      return { code: 0, stdout: String(args[1] === "--user" ? process.getuid!() : process.getgid!()) };
    if (args[0] === "dpkg") return { code: 0, stdout: "amd64" };
    if (args[0] === "dpkg-query") return { code: 0, stdout: "installed" };
    if (args[0] === "docker" && args[1] === "login") {
      inputs.push(options?.input);
      await writeFile(
        join(directory, ".docker/config.json"),
        JSON.stringify({ auths: { [args[2]]: { auth: "fixture" } } }),
        { mode: 0o644 }
      );
    }
    if (args[0] === "docker" && args[1] === "logout") {
      const path = join(directory, ".docker/config.json");
      const contents = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (contents !== undefined) {
        const config = JSON.parse(contents);
        delete config.auths?.[args[2]];
        await writeFile(path, JSON.stringify(config));
      }
    }
    return { code: 0, stdout: "" };
  };
  const options: Options = {
    instance: "main",
    config: source,
    apiKeyFile: key,
    skodyUrl: "https://tenant.example.com",
    pullPolicy: "never",
    apply: true,
  };
  const dependencies = {
    executable,
    directory,
    cronPath: join(root, "cron-job"),
    templates,
    run,
    probe: async (endpoint: Endpoint) => {
      probes.push(endpoint);
      return { ok: true, detail: "fixture connected" };
    },
    aptEndpoints: async () => [] as Endpoint[],
    log: (message: string) => {
      logs.push(message);
    },
    rootOwner: { uid: process.getuid!(), gid: process.getgid!() },
    ask: async (label: string) => {
      throw new Error(`Missing input: ${label}`);
    },
    install: async () => {
      installs++;
    },
  };
  return {
    root,
    directory,
    source,
    key,
    password,
    inputs,
    probes,
    state,
    options,
    dependencies,
    commands,
    logs,
    installs: () => installs,
  };
}

for (const apply of [false, true]) {
  test(`${apply ? "apply" : "inspection"} stops on registry connectivity failure before prompts or changes`, async () => {
    const f = await fixture();
    try {
      await assert.rejects(
        setup(
          { instance: "main", apply },
          {
            ...f.dependencies,
            probe: async () => ({ ok: false, detail: "DNS: ENOTFOUND" }),
          }
        ),
        /Connectivity check failed; no setup changes applied/
      );
      assert.equal(f.installs(), 0);
      assert.ok(
        !f.commands.some((args) =>
          args.some((arg) => ["useradd", "usermod", "enable", "install", "pull", "--check"].includes(arg))
        )
      );
      await assert.rejects(stat(f.directory), { code: "ENOENT" });
      assert.match(f.logs.join("\n"), /Runner registry: skodypublicacr.azurecr.us:443.*DNS: ENOTFOUND/);
      assert.match(f.logs.join("\n"), /Connectivity preflight: FAILED/);
      assert.doesNotMatch(f.logs.join("\n"), /Read and validate configuration/);
    } finally {
      await rm(f.root, { recursive: true });
    }
  });

  test(`${apply ? "apply" : "inspection"} stops for ERP or tenant failure before planning or changes`, async () => {
    const f = await fixture();
    try {
      await assert.rejects(
        setup(
          { ...f.options, apply },
          {
            ...f.dependencies,
            probe: async (endpoint) => ({
              ok: !["Skody API", "ERP"].includes(endpoint.label),
              detail: "TCP: ECONNREFUSED",
            }),
          }
        ),
        /Connectivity check failed/
      );
      assert.equal(f.installs(), 0);
      await assert.rejects(stat(f.directory), { code: "ENOENT" });
      const output = f.logs.join("\n");
      assert.match(output, /Skody API: tenant.example.com:443.*ECONNREFUSED/);
      assert.match(output, /ERP: sql.example.invalid:1433.*ECONNREFUSED/);
      assert.doesNotMatch(output, /Inspect host and plan changes|secret-api-key|secret-sql-password/);
    } finally {
      await rm(f.root, { recursive: true });
    }
  });

  test(`${apply ? "apply" : "inspection"} honors --force but keeps failed connectivity visible`, async () => {
    const f = await fixture();
    try {
      await setup(
        { ...f.options, apply, force: true },
        {
          ...f.dependencies,
          probe: async () => ({ ok: false, detail: "TCP: ECONNREFUSED" }),
        }
      );
      assert.equal(f.installs(), apply ? 1 : 0);
      assert.match(f.logs.join("\n"), /Continuing despite connectivity failures because --force was supplied/);
      assert.match(f.logs.join("\n"), /Connectivity preflight: FAILED \(continued with --force\)/);
      assert.match(f.logs.join("\n"), /Setup summary: (COMPLETE|INSPECTION) WITH WARNINGS/);
      if (apply) assert.ok(f.commands.some((args) => args.includes("--check")));
    } finally {
      await rm(f.root, { recursive: true });
    }
  });
}

test("both modes always check Azure and GitHub with an installed local image and complete packages", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    for (const apply of [false, true]) {
      f.probes.length = 0;
      await setup({ instance: "main", apply }, f.dependencies);
      assert.deepEqual(f.probes, [
        { label: "Runner registry", host: "skodypublicacr.azurecr.us", port: 443, tls: true },
        { label: "GitHub releases", host: "github.com", port: 443, tls: true },
        { label: "GitHub release assets", host: "release-assets.githubusercontent.com", port: 443, tls: true },
        { label: "Skody API", host: "tenant.example.com", port: 443, tls: true },
        { label: "ERP", host: "sql.example.invalid", port: 1433, tls: false },
      ]);
    }
  } finally {
    await rm(f.root, { recursive: true });
  }
});

for (const apply of [false, true]) {
  for (const host of ["skodypublicacr.azurecr.us", "github.com", "release-assets.githubusercontent.com"]) {
    test(`${apply ? "apply" : "inspection"} stops when ${host} is unavailable even with --pull-policy never`, async () => {
      const f = await fixture();
      try {
        await assert.rejects(
          setup(
            { instance: "main", apply, pullPolicy: "never" },
            {
              ...f.dependencies,
              probe: async (endpoint) => ({ ok: endpoint.host !== host, detail: "DNS: ENOTFOUND" }),
            }
          ),
          /Connectivity check failed; no setup changes applied/
        );
        assert.equal(f.installs(), 0);
        await assert.rejects(stat(f.directory), { code: "ENOENT" });
        assert.doesNotMatch(f.logs.join("\n"), /Read and validate configuration/);
        assert.ok(f.logs.some((line) => line.includes("FAILED") && line.includes(host)));
      } finally {
        await rm(f.root, { recursive: true });
      }
    });
  }
}

test("missing packages check configured APT endpoints before package installation", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      setup(f.options, {
        ...f.dependencies,
        run: (args, options) =>
          args[0] === "dpkg-query" && args.at(-1) === "cron"
            ? Promise.resolve({ code: 1, stdout: "" })
            : f.dependencies.run(args, options),
        aptEndpoints: async () => [{ label: "APT repository", host: "mirror.example.invalid", port: 80, tls: false }],
        probe: async (endpoint) => ({ ok: endpoint.label !== "APT repository", detail: "TCP timed out after 10s" }),
      }),
      /Connectivity check failed/
    );
    assert.match(f.logs.join("\n"), /APT repository: mirror.example.invalid:80/);
    assert.equal(f.installs(), 0);
    await assert.rejects(stat(f.directory), { code: "ENOENT" });
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("sets up private files, enables services, and never starts the snapshot", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    for (const path of [".env", "config/adapter.config.json", "secrets/skody-api-key"])
      assert.equal((await stat(join(f.directory, path))).mode & 0o777, 0o600);
    for (const path of ["config", "secrets", "data", ".docker"])
      assert.equal((await stat(join(f.directory, path))).mode & 0o777, 0o700);
    assert.equal((await stat(join(f.directory, "run.sh"))).mode & 0o777, 0o755);
    assert.equal((await stat(join(f.directory, "adapter-skody-setup"))).mode & 0o777, 0o755);
    assert.equal(await readFile(join(f.directory, "adapter-skody-setup"), "utf8"), "fixture executable");
    assert.equal(await readFile(join(f.directory, "run.sh"), "utf8"), templates["run.sh"]);
    assert.match(await readFile(join(f.directory, ".env"), "utf8"), /ADAPTER_IMAGE=skody-canonical-runner:local/);
    assert.match(
      await readFile(join(f.directory, ".env"), "utf8"),
      new RegExp(`RUNNER_UID=${process.getuid!()}\nRUNNER_GID=${process.getgid!()}`)
    );
    assert.match(await readFile(join(f.directory, "cron.example"), "utf8"), /\* skody-adapter-main \/opt/);
    assert.ok(f.commands.some((args) => args.join(" ") === "usermod --append --groups docker skody-adapter-main"));
    const dockerCommands = f.commands.filter(
      (args) => args.includes("docker") && ["info", "inspect", "config"].some((operation) => args.includes(operation))
    );
    assert.ok(dockerCommands.length >= 3);
    assert.ok(dockerCommands.every((args) => args.slice(0, 4).join(" ") === "runuser --user skody-adapter-main --"));
    for (const service of ["docker.service", "cron.service"])
      assert.ok(f.commands.some((args) => args.join(" ") === `systemctl enable --now ${service}`));
    const cron = await readFile(f.dependencies.cronPath, "utf8");
    assert.match(cron, /^\* \* \* \* \* skody-adapter-main .* --scheduled$/m);
    assert.equal(cron.split("\n").filter((line) => line.startsWith("* ")).length, 1);
    assert.ok(f.commands.some((args) => args.includes("config") && args.includes("--quiet")));
    assert.ok(!f.commands.some((args) => args.includes("pull") || args.includes("crontab")));
    const check = f.commands.find((args) => args.includes("--check"));
    assert.ok(check);
    assert.ok(!check.includes("flock"));
    await assert.rejects(stat(join(f.directory, "run.lock")), { code: "ENOENT" });
    assert.ok(check.includes("90s"));
    assert.deepEqual(check.slice(check.indexOf("run")), [
      "run",
      "--rm",
      "--no-deps",
      "--pull",
      "never",
      "-T",
      ...runnerColorArgs(),
      "adapter",
      "--check",
    ]);
    assert.ok(f.commands.filter((args) => args.includes("run")).every((args) => args.includes("--check")));
    assert.doesNotMatch(JSON.stringify([f.logs, f.commands]), /secret-api-key|secret-sql-password/);
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("reruns preserve secrets, extensions, custom templates and run data while fixing modes", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    const config = await readFile(join(f.directory, "config/adapter.config.json"), "utf8");
    await writeFile(join(f.directory, "data/keep"), "retained");
    await writeFile(join(f.directory, "cron.example"), "operator's schedule\n");
    await chmod(join(f.directory, "secrets/skody-api-key"), 0o644);
    await writeFile(f.dependencies.executable, "updated executable");
    await setup({ instance: "main", apply: true }, f.dependencies);
    assert.equal(await readFile(join(f.directory, "config/adapter.config.json"), "utf8"), config);
    assert.equal(await readFile(join(f.directory, "data/keep"), "utf8"), "retained");
    assert.equal(await readFile(join(f.directory, "adapter-skody-setup"), "utf8"), "updated executable");
    assert.equal(await readFile(join(f.directory, "cron.example"), "utf8"), "operator's schedule\n");
    assert.equal((await stat(join(f.directory, "secrets/skody-api-key"))).mode & 0o777, 0o600);
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("new shared instance parents remain traversable under setup's private umask", async () => {
  const f = await fixture();
  const previous = process.umask(0o077);
  try {
    const directory = join(f.root, "new-parent", "instances", "main");
    await setup(f.options, { ...f.dependencies, directory });
    for (const path of [join(f.root, "new-parent"), join(f.root, "new-parent", "instances"), directory])
      assert.equal((await stat(path)).mode & 0o777, 0o755);
    assert.equal((await stat(join(directory, "secrets"))).mode & 0o777, 0o700);
  } finally {
    process.umask(previous);
    await rm(f.root, { recursive: true });
  }
});

test("explicit replacement settings fail without changing an existing deployment", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    await assert.rejects(
      setup({ ...f.options, skodyUrl: "https://another.example.com" }, f.dependencies),
      /Different settings/
    );
    await writeFile(f.key, "different-secret");
    await assert.rejects(setup(f.options, f.dependencies), /different API key/);
    assert.equal(await readFile(join(f.directory, "secrets/skody-api-key"), "utf8"), "secret-api-key\n");
    assert.equal(f.installs(), 1);
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("migration refreshes only runtime IDs while retaining settings and run artifacts", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    const env = (await readFile(join(f.directory, ".env"), "utf8"))
      .replace(/^RUNNER_UID=.*$/m, "RUNNER_UID=1234")
      .replace(/^RUNNER_GID=.*$/m, "RUNNER_GID=1235")
      .replace("RUNNER_RETENTION_DAYS=7", "RUNNER_RETENTION_DAYS=14");
    await writeFile(join(f.directory, ".env"), `${env}# Customer comment\n`);
    await mkdir(join(f.directory, "data/runs/old"), { recursive: true });
    await writeFile(join(f.directory, "data/runs/old/console.log"), "old startup failure\n");
    await setup({ instance: "main", apply: true }, f.dependencies);
    const updated = await readFile(join(f.directory, ".env"), "utf8");
    assert.match(updated, /RUNNER_RETENTION_DAYS=14/);
    assert.match(updated, /# Customer comment/);
    assert.equal(updated.match(/^RUNNER_UID=/gm)?.length, 1);
    assert.match(updated, new RegExp(`RUNNER_UID=${process.getuid!()}\nRUNNER_GID=${process.getgid!()}`));
    assert.equal(await readFile(join(f.directory, "data/runs/old/console.log"), "utf8"), "old startup failure\n");
    assert.ok(
      f.commands.some(
        (args) =>
          args.join(" ") ===
          `chown --recursive --no-dereference ${process.getuid!()}:${process.getgid!()} ${join(f.directory, "data")}`
      )
    );
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("inspection with supplied inputs leaves packages and filesystem untouched", async () => {
  const f = await fixture();
  try {
    await setup({ ...f.options, apply: false }, f.dependencies);
    assert.equal(f.installs(), 0);
    assert.equal(f.state.timezone, "UTC");
    assert.match(f.logs.join("\n"), /Facility timezone: America\/New_York/);
    assert.match(f.logs.join("\n"), /Snapshot window: \* 1-2 \* \* \* \(America\/New_York\)/);
    assert.ok(!f.commands.some((args) => args[0] === "timedatectl" && args[1] === "set-timezone"));
    await assert.rejects(stat(f.directory), { code: "ENOENT" });
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("apply stores facility scheduling without changing the host timezone", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    assert.equal(f.state.timezone, "UTC");
    assert.equal(JSON.parse(await readFile(join(f.directory, "schedule.json"), "utf8")).timezone, "America/New_York");
    await setup({ instance: "main", apply: true }, f.dependencies);
    assert.ok(!f.commands.some((args) => args.includes("set-timezone")));
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("imported timezone aliases are normalized for scheduling without changing the customer's JSON", async () => {
  const f = await fixture();
  try {
    const config = JSON.parse(await readFile(f.source, "utf8"));
    config.IANA_TIMEZONE = "america/new_york";
    await writeFile(f.source, JSON.stringify(config));
    await setup(f.options, f.dependencies);
    assert.equal(f.state.timezone, "UTC");
    assert.equal(JSON.parse(await readFile(join(f.directory, "schedule.json"), "utf8")).timezone, "America/New_York");
    assert.equal(
      JSON.parse(await readFile(join(f.directory, "config/adapter.config.json"), "utf8")).IANA_TIMEZONE,
      "america/new_york"
    );
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("inspection on a fresh host reports missing setup without asking for inputs or changing the host", async () => {
  const f = await fixture();
  try {
    const run: Run = (args, options) => {
      assert.ok(["dpkg", "dpkg-query", "docker", "getent", "systemctl", "timedatectl"].includes(args[0]));
      assert.ok(!args.some((arg) => ["install", "enable", "start", "login", "pull"].includes(arg)));
      if (args[0] === "systemctl") return Promise.resolve({ code: 1, stdout: "inactive" });
      if (args[0] === "dpkg-query" && args.at(-1) === "cron") return Promise.resolve({ code: 1, stdout: "" });
      return f.dependencies.run(args, options);
    };
    await setup({ instance: "main", apply: false }, { ...f.dependencies, run });
    assert.equal(f.installs(), 0);
    await assert.rejects(stat(f.directory), { code: "ENOENT" });
    const output = f.logs.join("\n");
    assert.match(output, /Install missing packages: cron/);
    assert.match(output, /Create the skody-adapter-main service account/);
    assert.match(output, /Enable docker.service at boot/);
    assert.match(output, /Start cron.service/);
    assert.match(output, /Adapter configuration is needed/);
    assert.match(output, /API key is needed/);
    assert.match(output, /Tenant URL is needed/);
    assert.match(output, /Inspection only; no setup changes applied/);
    assert.match(output, /Runner health check: SKIPPED/);
    assert.match(output, /Missing installed path: .*\.env/);
    assert.ok(!f.commands.some((args) => args.includes("--check")));
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("inspection reports a configured installation without rewriting files or inspecting runs", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    // A previous execution's contents must have no influence on setup inspection.
    await mkdir(join(f.directory, "data/runs/broken"), { recursive: true });
    await writeFile(join(f.directory, "data/runs/broken/diagnostics.ndjson"), "invalid log");
    const paths = [
      ".env",
      "config/adapter.config.json",
      "secrets/skody-api-key",
      "adapter-skody-setup",
      "schedule.json",
      "compose.yaml",
    ];
    const before = await Promise.all(paths.map((path) => stat(join(f.directory, path))));
    const cronBefore = await stat(f.dependencies.cronPath);
    f.logs.length = 0;
    f.commands.length = 0;
    await setup({ instance: "main", apply: false }, f.dependencies);
    assert.ok(f.logs.includes("No local setup changes needed."));
    assert.equal(f.installs(), 1);
    const after = await Promise.all(paths.map((path) => stat(join(f.directory, path))));
    assert.equal((await stat(f.dependencies.cronPath)).mtimeMs, cronBefore.mtimeMs);
    for (let i = 0; i < paths.length; i++) {
      for (const field of ["mode", "uid", "gid", "ino", "mtimeMs", "ctimeMs"] as const)
        assert.equal(after[i][field], before[i][field], `${paths[i]} ${field}`);
    }
    assert.ok(
      f.commands.every((args) =>
        ["dpkg", "dpkg-query", "docker", "getent", "id", "systemctl", "timedatectl", "runuser"].includes(args[0])
      )
    );
    assert.ok(!f.commands.some((args) => args.some((arg) => ["enable", "start", "login", "pull"].includes(arg))));
    assert.ok(f.commands.at(-1)?.includes("--check"));
    assert.ok(f.commands.at(-1)?.includes("--pull"));
    assert.ok(f.commands.at(-1)?.includes("never"));
    assert.match(f.logs.join("\n"), /Runner health check: PASSED/);
    assert.equal(await readFile(join(f.directory, "data/runs/broken/diagnostics.ndjson"), "utf8"), "invalid log");
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("inspection reports permission, identity, executable and group repairs without applying them", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    const key = join(f.directory, "secrets/skody-api-key");
    await chmod(key, 0o644);
    const env = (await readFile(join(f.directory, ".env"), "utf8")).replace(/^RUNNER_UID=.*$/m, "RUNNER_UID=7");
    await writeFile(join(f.directory, ".env"), env);
    await writeFile(f.dependencies.executable, "new executable");
    f.logs.length = 0;
    const run: Run = (args, options) => {
      if (args[0] === "id" && args[1] === "--groups") return Promise.resolve({ code: 0, stdout: "skody-adapter-main" });
      if (args[0] === "systemctl" && args[1] === "is-enabled")
        return Promise.resolve({ code: 0, stdout: "enabled-runtime" });
      return f.dependencies.run(args, options);
    };
    await setup({ instance: "main", apply: false }, { ...f.dependencies, run });
    const output = f.logs.join("\n");
    assert.match(output, /Repair ownership or permissions: .*secrets\/skody-api-key/);
    assert.match(output, /Update RUNNER_UID and RUNNER_GID/);
    assert.match(output, /Replace the installed setup executable/);
    assert.match(output, /Add skody-adapter-main to the docker group/);
    assert.match(output, /Enable docker.service at boot/);
    assert.match(output, /Runner health check: SKIPPED/);
    assert.match(output, /Installed RUNNER_UID and RUNNER_GID must match/);
    assert.doesNotMatch(output, /secret-api-key|secret-sql-password/);
    assert.equal((await stat(key)).mode & 0o777, 0o644);
    assert.equal(await readFile(join(f.directory, ".env"), "utf8"), env);
    assert.equal(await readFile(join(f.directory, "adapter-skody-setup"), "utf8"), "fixture executable");
    assert.equal(f.installs(), 1);
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("inspection checks health despite pending executable and schedule changes; failure is a warning", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    await writeFile(f.dependencies.executable, "new executable");
    const cron = await readFile(f.dependencies.cronPath, "utf8");
    const schedule = await readFile(join(f.directory, "schedule.json"), "utf8");
    f.logs.length = 0;
    f.commands.length = 0;
    const run: Run = async (args, options) => {
      const result = await f.dependencies.run(args, options);
      return args.includes("--check") ? { code: 1, stdout: "" } : result;
    };
    await setup({ instance: "main", apply: false, deltaSchedule: "0 * * * *" }, { ...f.dependencies, run });
    assert.match(f.logs.join("\n"), /Replace the installed setup executable/);
    assert.match(f.logs.join("\n"), /Setup summary: INSPECTION WITH WARNINGS/);
    assert.match(f.logs.join("\n"), /Runner health check: FAILED/);
    assert.doesNotMatch(f.logs.join("\n"), /Installation is complete and schedules are enabled/);
    assert.equal(await readFile(f.dependencies.cronPath, "utf8"), cron);
    assert.equal(await readFile(join(f.directory, "schedule.json"), "utf8"), schedule);
    assert.equal(await readFile(join(f.directory, "adapter-skody-setup"), "utf8"), "fixture executable");
    assert.equal(f.installs(), 1);
  } finally {
    await rm(f.root, { recursive: true });
  }
});

for (const missing of ["schedule.json", "data", "account", "docker", "compose", "image"] as const) {
  test(`inspection skips health with a reason when installed ${missing} is unavailable`, async () => {
    const f = await fixture();
    try {
      await setup(f.options, f.dependencies);
      if (missing === "schedule.json" || missing === "data") await rm(join(f.directory, missing), { recursive: true });
      f.logs.length = 0;
      f.commands.length = 0;
      const run: Run = async (args, options) => {
        if (missing === "account" && args[0] === "getent") return { code: 2, stdout: "" };
        if (
          args[0] === "runuser" &&
          ((missing === "docker" && args.includes("info")) ||
            (missing === "compose" && args.includes("--quiet")) ||
            (missing === "image" && args.includes("inspect")))
        )
          return { code: 1, stdout: "" };
        return f.dependencies.run(args, options);
      };
      await setup({ instance: "main", apply: false }, { ...f.dependencies, run });
      assert.match(f.logs.join("\n"), /Runner health check: SKIPPED/);
      assert.match(
        f.logs.join("\n"),
        /Missing installed path|Service account .* not installed|Docker is unavailable|Compose configuration is not usable|not available locally/
      );
      assert.ok(!f.commands.some((args) => args.includes("--check")));
      assert.ok(!f.commands.some((args) => args.includes("pull")));
      assert.equal(f.installs(), 1);
      if (missing === "schedule.json" || missing === "data")
        await assert.rejects(stat(join(f.directory, missing)), { code: "ENOENT" });
    } finally {
      await rm(f.root, { recursive: true });
    }
  });
}

test("inspection with registry credentials does not log in, pull, or print secrets", async () => {
  const f = await fixture();
  try {
    await setup({ ...remoteOptions(f), apply: false }, f.dependencies);
    assert.deepEqual(f.inputs, []);
    assert.ok(!f.commands.some((args) => args.includes("login") || args.includes("pull")));
    assert.doesNotMatch(f.logs.join("\n"), /secret-registry-password|secret-api-key|secret-sql-password/);
    assert.equal(f.installs(), 0);
    await assert.rejects(stat(f.directory), { code: "ENOENT" });
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("invalid JSON and missing unattended inputs fail before host changes", async () => {
  const f = await fixture();
  try {
    await writeFile(f.source, "not JSON");
    await assert.rejects(setup(f.options, f.dependencies), /valid JSON/);
    await assert.rejects(setup({ ...f.options, force: true }, f.dependencies), /valid JSON/);
    await assert.rejects(setup({ instance: "main", apply: true }, f.dependencies), /Missing input/);
    assert.ok(
      f.commands.every(
        (args) =>
          ["dpkg", "dpkg-query"].includes(args[0]) ||
          ["docker --version", "docker compose version"].includes(args.join(" "))
      )
    );
    await assert.rejects(stat(f.directory), { code: "ENOENT" });
    assert.equal(f.installs(), 0);
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("linked deployment directories are rejected before installing anything", async () => {
  const f = await fixture();
  try {
    await mkdir(f.directory);
    await symlink(f.root, join(f.directory, "config"));
    await assert.rejects(setup(f.options, f.dependencies), /real directory/);
    assert.equal(f.installs(), 0);
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("missing local adapter image stops setup before the check or scheduling", async () => {
  const f = await fixture();
  try {
    const run: Run = (args, options) =>
      args.includes("inspect") ? Promise.resolve({ code: 1, stdout: "" }) : f.dependencies.run(args, options);
    await assert.rejects(setup(f.options, { ...f.dependencies, run }), /not present locally/);
    assert.ok(!f.commands.some((args) => args.includes("pull") || args.includes("--check")));
    await assert.rejects(stat(f.dependencies.cronPath), { code: "ENOENT" });
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("package installation failure leaves deployment files untouched and can be retried", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      setup(f.options, {
        ...f.dependencies,
        install: async () => {
          throw new Error("APT failed");
        },
      }),
      /APT failed/
    );
    await assert.rejects(stat(f.directory), { code: "ENOENT" });
    await setup(f.options, f.dependencies);
    assert.equal(await readFile(join(f.directory, "secrets/skody-api-key"), "utf8"), "secret-api-key\n");
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("public runner setup pulls anonymously without asking for registry credentials", async () => {
  const f = await fixture();
  try {
    await setup({ ...f.options, pullPolicy: "always" }, f.dependencies);
    assert.deepEqual(f.inputs, []);
    assert.ok(!f.commands.some((args) => args.includes("login")));
    const logout = f.commands.findIndex((args) => args.includes("logout"));
    const pull = f.commands.findIndex((args) => args.includes("pull"));
    assert.ok(logout >= 0 && pull > logout);
    assert.deepEqual(f.commands[logout], [
      "runuser",
      "--user",
      "skody-adapter-main",
      "--",
      "docker",
      "logout",
      "skodypublicacr.azurecr.us",
    ]);
    await assert.rejects(stat(join(f.directory, ".docker/config.json")), { code: "ENOENT" });
    assert.ok(f.logs.some((line) => line.includes("anonymous pulls")));
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("public inspection leaves old credentials untouched and apply removes them before pulling", async () => {
  const f = await fixture();
  try {
    const options = { ...f.options, pullPolicy: "always" };
    await setup({ ...options, apply: false }, f.dependencies);
    assert.equal(f.installs(), 0);
    assert.ok(!f.logs.some((line) => line.includes("Configure Docker credentials")));
    assert.ok(!f.commands.some((args) => args.includes("login") || args.includes("logout") || args.includes("pull")));
    await setup(options, f.dependencies);
    const path = join(f.directory, ".docker/config.json");
    const old = JSON.stringify({ auths: { "skodypublicacr.azurecr.us": { auth: "obsolete-fixture" } } });
    await writeFile(path, old);
    f.commands.length = 0;
    await setup({ instance: "main", apply: false }, f.dependencies);
    assert.equal(await readFile(path, "utf8"), old);
    assert.ok(!f.commands.some((args) => args.includes("logout")));
    await setup({ instance: "main", apply: true }, f.dependencies);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { auths: {} });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.ok(
      f.commands.findIndex((args) => args.includes("logout")) < f.commands.findIndex((args) => args.includes("pull"))
    );
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("a public image pull failure does not enable scheduling or report success", async () => {
  const f = await fixture();
  try {
    const run: Run = (args, options) =>
      args.includes("pull") ? Promise.resolve({ code: 1, stdout: "" }) : f.dependencies.run(args, options);
    await assert.rejects(setup({ ...f.options, pullPolicy: "always" }, { ...f.dependencies, run }), /failed \(exit/);
    assert.ok(!f.logs.some((line) => line.includes("Setup complete")));
    await assert.rejects(stat(f.dependencies.cronPath), { code: "ENOENT" });
  } finally {
    await rm(f.root, { recursive: true });
  }
});

for (const code of [1, 75, 124]) {
  test(`runner health check exit ${code} leaves setup complete with schedules enabled and a warning`, async () => {
    const f = await fixture();
    try {
      const run: Run = async (args, options) => {
        const result = await f.dependencies.run(args, options);
        if (!args.includes("--check")) return result;
        assert.equal(options?.inherit, true);
        assert.equal(options?.env?.DOCKER_CONFIG, join(f.directory, ".docker"));
        assert.deepEqual(args.slice(0, 4), ["runuser", "--user", "skody-adapter-main", "--"]);
        assert.deepEqual(args.slice(4, 8), ["timeout", "--kill-after=30s", "90s", "docker"]);
        assert.equal(
          JSON.parse(await readFile(join(f.directory, "schedule.json"), "utf8")).snapshotSchedule,
          "30 2 * * *"
        );
        assert.match(await readFile(f.dependencies.cronPath, "utf8"), /--scheduled/);
        assert.ok(f.commands.some((command) => command.join(" ") === "systemctl enable --now cron.service"));
        return { code, stdout: "" };
      };
      await setup({ ...f.options, snapshotSchedule: "30 2 * * *" }, { ...f.dependencies, run });
      assert.equal(f.state.timezone, "UTC");
      assert.ok(f.commands.at(-1)?.includes("--check"), "the health check must be the final command");
      assert.ok(f.logs.some((line) => line.includes(`Runner health check failed (exit ${code})`)));
      assert.ok(f.logs.some((line) => line.includes("Setup summary: COMPLETE WITH WARNINGS")));
      assert.ok(f.logs.some((line) => line.includes("Installation is complete and schedules are enabled")));
      assert.ok(f.logs.some((line) => line.includes("Runner health check: FAILED")));
      assert.ok(!f.logs.some((line) => /Stopped during|health check passed/.test(line)));
    } finally {
      await rm(f.root, { recursive: true });
    }
  });
}

test("schedule changes survive a failed final health check and a healthy rerun clears the warning", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    const config = await readFile(join(f.directory, "config/adapter.config.json"), "utf8");
    const run: Run = (args, options) =>
      args.includes("--check") ? Promise.resolve({ code: 1, stdout: "" }) : f.dependencies.run(args, options);
    f.logs.length = 0;
    await setup({ instance: "main", apply: true, snapshotSchedule: "*/5 * * * *" }, { ...f.dependencies, run });
    const schedule = await readFile(join(f.directory, "schedule.json"), "utf8");
    assert.equal(JSON.parse(schedule).snapshotSchedule, "*/5 * * * *");
    assert.equal(await readFile(join(f.directory, "config/adapter.config.json"), "utf8"), config);
    assert.ok(f.logs.some((line) => line.includes("Setup summary: COMPLETE WITH WARNINGS")));
    f.logs.length = 0;
    await setup({ instance: "main", apply: true }, f.dependencies);
    assert.equal(await readFile(join(f.directory, "schedule.json"), "utf8"), schedule);
    assert.ok(f.logs.some((line) => line.includes("Runner health check: PASSED")));
    assert.ok(f.logs.some((line) => line === "Setup summary: COMPLETE"));
    assert.ok(!f.logs.some((line) => line.includes("WARNINGS")));
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("a final health-check process error warns without undoing installation", async () => {
  const f = await fixture();
  try {
    const run: Run = async (args, options) => {
      if (args.includes("--check")) throw new Error("Cannot start the check process.");
      return f.dependencies.run(args, options);
    };
    await setup(f.options, { ...f.dependencies, run });
    assert.ok((await stat(join(f.directory, "schedule.json"))).isFile());
    assert.ok((await stat(f.dependencies.cronPath)).isFile());
    assert.ok(f.logs.some((line) => line.includes("Runner health check could not run")));
    assert.ok(f.logs.some((line) => line.includes("Setup summary: COMPLETE WITH WARNINGS")));
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("a local scheduling service failure still fails setup before the final health check", async () => {
  const f = await fixture();
  try {
    const run: Run = async (args, options) => {
      const result = await f.dependencies.run(args, options);
      return args.join(" ") === "systemctl enable --now cron.service" ? { code: 1, stdout: "" } : result;
    };
    await assert.rejects(setup(f.options, { ...f.dependencies, run }), /cron.service failed/);
    assert.ok(!f.commands.some((args) => args.includes("--check")));
    assert.ok(f.logs.some((line) => line.includes("Setup summary: FAILED")));
    assert.ok(f.logs.some((line) => line.includes("Stopped during: Enable instance schedules")));
    assert.ok(!f.logs.some((line) => line.includes("Setup complete")));
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("private ACR setup passes the password through stdin, secures Docker config, and pulls before success", async () => {
  const f = await fixture();
  try {
    await setup(remoteOptions(f), f.dependencies);
    assert.deepEqual(f.inputs, ["secret-registry-password\n"]);
    assert.equal((await stat(join(f.directory, ".docker/config.json"))).mode & 0o777, 0o600);
    const login = f.commands.findIndex((args) => args.includes("login"));
    const pull = f.commands.findIndex((args) => args.includes("pull"));
    assert.ok(login >= 0 && pull > login);
    assert.ok(f.commands.findIndex((args) => args.join(" ") === "systemctl enable --now cron.service") > pull);
    assert.deepEqual(f.commands[login], [
      "runuser",
      "--user",
      "skody-adapter-main",
      "--",
      "docker",
      "login",
      "private.azurecr.us",
      "--username",
      "install-01",
      "--password-stdin",
    ]);
    assert.ok(!f.commands[pull].includes("flock"));
    assert.ok(f.commands[pull].includes("300s"));
    assert.doesNotMatch(JSON.stringify([f.logs, f.commands]), /secret-registry-password/);
    const env = await readFile(join(f.directory, ".env"), "utf8");
    assert.match(env, /RUNNER_PULL_POLICY=always/);
    assert.match(env, /ADAPTER_IMAGE=private.azurecr.us\/canonical\/runner:stable/);
    assert.doesNotMatch(env, /secret-registry-password/);
    assert.deepEqual(await readdir(join(f.directory, "secrets")), ["skody-api-key"]);
    const check = f.commands.findIndex((args) => args.includes("--check"));
    assert.ok(check > pull);
    assert.ok(f.commands.findIndex((args) => args.join(" ") === "systemctl enable --now cron.service") < check);
    assert.ok(f.commands.filter((args) => args.includes("run")).every((args) => args.includes("--check")));
    assert.ok(!f.commands.some((args) => args.includes("crontab")));
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("reruns reuse Docker credentials and explicit rotation replaces only Docker authentication", async () => {
  const f = await fixture();
  try {
    await setup(remoteOptions(f), f.dependencies);
    const config = await readFile(join(f.directory, "config/adapter.config.json"), "utf8");
    await chmod(join(f.directory, ".docker/config.json"), 0o644);
    await setup({ instance: "main", apply: true }, f.dependencies);
    assert.equal(f.inputs.length, 1);
    assert.equal((await stat(join(f.directory, ".docker/config.json"))).mode & 0o777, 0o600);
    await writeFile(f.password, "replacement-secret\n");
    await setup(
      { instance: "main", apply: true, registryUsername: "install-01", registryPasswordFile: f.password },
      f.dependencies
    );
    assert.deepEqual(f.inputs, ["secret-registry-password\n", "replacement-secret\n"]);
    assert.equal(await readFile(join(f.directory, "config/adapter.config.json"), "utf8"), config);
    assert.equal(await readFile(join(f.directory, "secrets/skody-api-key"), "utf8"), "secret-api-key\n");
  } finally {
    await rm(f.root, { recursive: true });
  }
});

for (const failure of ["login", "pull"]) {
  test(`failed ${failure} does not report setup success or start a snapshot`, async () => {
    const f = await fixture();
    try {
      const run: Run = (args, options) =>
        args.includes(failure)
          ? Promise.resolve({ code: failure === "pull" ? 124 : 1, stdout: "" })
          : f.dependencies.run(args, options);
      await assert.rejects(setup(remoteOptions(f), { ...f.dependencies, run }), /failed \(exit/);
      assert.ok(!f.logs.some((line) => line.includes("Setup complete")));
      assert.ok(!f.commands.some((args) => args.includes("run")));
      await assert.rejects(stat(f.dependencies.cronPath), { code: "ENOENT" });
      assert.ok(!f.commands.some((args) => args.join(" ") === "systemctl enable --now cron.service"));
    } finally {
      await rm(f.root, { recursive: true });
    }
  });
}

test("remote setup requires unattended credentials or a hidden interactive password", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      setup(
        { ...f.options, image: "private.azurecr.us/canonical/runner:stable", pullPolicy: "always" },
        f.dependencies
      ),
      /Missing input: Registry username/
    );
    assert.equal(f.installs(), 0);
    const hidden: string[] = [];
    await setup(
      { ...f.options, pullPolicy: "always", image: "registry.azurecr.us/canonical/runner:stable", apply: true },
      {
        ...f.dependencies,
        ask: async (label, _fallback, secret) => {
          if (secret) hidden.push(label);
          if (label === "Registry username") return "install-01";
          if (label === "Registry password (hidden)") return "interactive-secret";
          throw new Error(`Unexpected prompt ${label}`);
        },
      }
    );
    assert.deepEqual(hidden, ["Registry password (hidden)"]);
    assert.doesNotMatch(JSON.stringify([f.logs, f.commands]), /interactive-secret/);
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("stale launchers require explicit migration before host changes", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    await writeFile(join(f.directory, "run.sh"), "old local-only launcher\n");
    await assert.rejects(setup({ instance: "main", apply: true }, f.dependencies), /Pause the schedule/);
    assert.equal(f.installs(), 1);
    assert.equal(await readFile(join(f.directory, "run.sh"), "utf8"), "old local-only launcher\n");
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("linked Docker credential files are rejected before login", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    await symlink(f.key, join(f.directory, ".docker/config.json"));
    await assert.rejects(setup(remoteOptions(f), f.dependencies), /regular file without links/);
    assert.equal(f.inputs.length, 0);
    assert.equal(await readFile(f.key, "utf8"), "secret-api-key\n");
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test("the distributed x64 image is rejected on an arm64 host before installing packages", async () => {
  const f = await fixture();
  try {
    const run: Run = (args, options) =>
      args[0] === "dpkg" ? Promise.resolve({ code: 0, stdout: "arm64" }) : f.dependencies.run(args, options);
    await assert.rejects(setup(remoteOptions(f), { ...f.dependencies, run }), /x64/);
    assert.equal(f.installs(), 0);
  } finally {
    await rm(f.root, { recursive: true });
  }
});
