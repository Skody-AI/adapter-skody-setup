import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setup } from "../src/setup.ts";
import type { Options } from "../src/setup.ts";
import type { Run } from "../src/host.ts";
import { loadTemplates } from "../src/templates.ts";

const temporary = resolve(".agent/temp/tests");
await mkdir(temporary, { recursive: true });
const templates = await loadTemplates();

async function fixture() {
  const root = await mkdtemp(join(temporary, "setup-"));
  const directory = join(root, "deployment");
  const source = join(root, "input.json");
  const key = join(root, "key");
  const config = JSON.parse(templates["adapter.config.example.json"]);
  config.ERP_CONNECTION.auth.password = "secret-sql-password";
  await writeFile(source, JSON.stringify(config), { mode: 0o600 });
  await writeFile(key, "secret-api-key\n", { mode: 0o600 });
  const commands: string[][] = [];
  const logs: string[] = [];
  let installs = 0;
  const run: Run = async (args) => {
    commands.push(args);
    if (args[0] === "dpkg") return { code: 0, stdout: "amd64" };
    if (args[0] === "dpkg-query") return { code: 0, stdout: "installed" };
    return { code: 0, stdout: "" };
  };
  const options: Options = { config: source, apiKeyFile: key, skodyUrl: "https://tenant.example.com", yes: true };
  const dependencies = {
    directory,
    templates,
    run,
    log: (message: string) => {
      logs.push(message);
    },
    containerUid: process.getuid!(),
    rootUid: process.getuid!(),
    ask: async () => {
      throw new Error("Unexpected prompt");
    },
    install: async () => {
      installs++;
    },
  };
  return { root, directory, source, key, options, dependencies, commands, logs, installs: () => installs };
}

test("sets up private files, enables services, and never starts the snapshot", async () => {
  const f = await fixture();
  try {
    await setup(f.options, f.dependencies);
    for (const path of [".env", "config/adapter.config.json", "secrets/skody-api-key"])
      assert.equal((await stat(join(f.directory, path))).mode & 0o777, 0o600);
    for (const path of ["config", "secrets", "data", ".docker"])
      assert.equal((await stat(join(f.directory, path))).mode & 0o777, 0o700);
    assert.equal((await stat(join(f.directory, "run.sh"))).mode & 0o777, 0o755);
    assert.equal(await readFile(join(f.directory, "run.sh"), "utf8"), templates["run.sh"]);
    assert.match(await readFile(join(f.directory, ".env"), "utf8"), /ADAPTER_IMAGE=skody-canonical-runner:local/);
    assert.ok(f.commands.some((args) => args.join(" ") === "systemctl enable --now docker.service cron.service"));
    assert.ok(f.commands.some((args) => args.includes("config") && args.includes("--quiet")));
    assert.ok(!f.commands.some((args) => args.includes("pull") || args.includes("run") || args.includes("crontab")));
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
    await setup({ yes: true }, f.dependencies);
    assert.equal(await readFile(join(f.directory, "config/adapter.config.json"), "utf8"), config);
    assert.equal(await readFile(join(f.directory, "data/keep"), "utf8"), "retained");
    assert.equal(await readFile(join(f.directory, "cron.example"), "utf8"), "operator's schedule\n");
    assert.equal((await stat(join(f.directory, "secrets/skody-api-key"))).mode & 0o777, 0o600);
  } finally {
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

test("declining setup leaves packages and filesystem untouched", async () => {
  const f = await fixture();
  try {
    await setup({ ...f.options, image: "runner:local", yes: false }, { ...f.dependencies, ask: async () => "no" });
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
    await assert.rejects(setup({ yes: true }, f.dependencies), /Unattended setup requires/);
    assert.deepEqual(f.commands, []);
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

test("missing adapter image is reported without pulling or failing host setup", async () => {
  const f = await fixture();
  try {
    const run: Run = (args, options) =>
      args.includes("inspect") ? Promise.resolve({ code: 1, stdout: "" }) : f.dependencies.run(args, options);
    await setup(f.options, { ...f.dependencies, run });
    assert.ok(f.logs.some((line) => line.includes("not present locally")));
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
