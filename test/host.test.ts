import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectHost, installPackages, validatePlatform, run } from "../src/host.ts";
import type { Run } from "../src/host.ts";

function host(packages: string[], docker = false, compose = false): Run {
  return async (args) => {
    if (args[0] === "dpkg") return { code: 0, stdout: "amd64\n" };
    if (args[0] === "dpkg-query")
      return { code: 0, stdout: packages.includes(args.at(-1)!) ? "installed" : "not-installed" };
    if (args.join(" ") === "docker --version") return { code: docker ? 0 : 127, stdout: "" };
    if (args.join(" ") === "docker compose version") return { code: compose ? 0 : 1, stdout: "" };
    throw new Error(`Unexpected command: ${args.join(" ")}`);
  };
}

test("supports the recommended Ubuntu VM only", () => {
  validatePlatform("linux", 'ID=ubuntu\nVERSION_ID="24.04"\n');
  assert.throws(() => validatePlatform("linux", 'ID=ubuntu\nVERSION_ID="22.04"\n'));
  assert.throws(() => validatePlatform("darwin", 'ID=ubuntu\nVERSION_ID="24.04"\n'));
});

test("zx preserves literal arguments and confines Docker commands to the local daemon", async () => {
  const result = await run(["printf", "%s", "literal $(not-a-command); value"]);
  assert.deepEqual(result, { code: 0, stdout: "literal $(not-a-command); value" });
  const env = await run(["printenv", "DOCKER_HOST"], { env: { DOCKER_HOST: "tcp://remote:2375" } });
  assert.equal(env.stdout.trim(), "unix:///var/run/docker.sock");
  const override = await run(["printenv", "ADAPTER_IMAGE"], { env: { ADAPTER_IMAGE: "wrong-image" } });
  assert.equal(override.code, 1);
  const input = await run(["cat"], { input: "literal secret $(never-execute)\n" });
  assert.equal(input.stdout, "literal secret $(never-execute)\n");
  const policy = await run(["printenv", "RUNNER_PULL_POLICY"], { env: { RUNNER_PULL_POLICY: "never" } });
  assert.equal(policy.code, 1);
  for (const name of ["RUNNER_UID", "RUNNER_GID", "RUNNER_EXECUTION_ID", "RUNNER_HOST_BOOT_ID"]) {
    const identity = await run(["printenv", name], { env: { [name]: "0" } });
    assert.equal(identity.code, 1);
  }
});

test("fresh host plans official Docker and launcher prerequisites", async () => {
  const plan = await inspectHost(host([]));
  assert.equal(plan.dockerRepository, true);
  for (const name of ["docker-ce", "docker-compose-plugin", "curl", "cron", "util-linux", "tzdata"])
    assert.ok(plan.packages.includes(name));
});

test("working Docker and Compose are reused without package changes", async () => {
  const plan = await inspectHost(host(["ca-certificates", "curl", "cron", "util-linux", "tzdata"], true, true));
  assert.deepEqual(plan.packages, []);
  assert.equal(plan.dockerRepository, false);
});

test("Ubuntu Docker uses Ubuntu Compose without replacing the runtime", async () => {
  const plan = await inspectHost(host(["docker.io"], true));
  assert.equal(plan.dockerRepository, false);
  assert.ok(plan.packages.includes("docker-compose-v2"));
  assert.ok(!plan.packages.includes("docker-ce"));
});

test("unknown or conflicting runtimes require operator resolution", async () => {
  await assert.rejects(inspectHost(host([], true)), /matching Compose/);
  await assert.rejects(inspectHost(host(["containerd"])), /conflicts with: containerd/);
});

test("installer uses signed Docker APT source and never removes packages or pulls an image", async () => {
  const commands: string[][] = [];
  const written = new Map<string, string>();
  await installPackages(
    async (args) => {
      commands.push(args);
      return { code: 0, stdout: "" };
    },
    await inspectHost(host([])),
    {
      read: async () => undefined,
      write: async (path, content) => {
        written.set(path, content);
      },
    }
  );
  assert.match(written.get("/etc/apt/sources.list.d/docker.sources")!, /Signed-By: \/etc\/apt\/keyrings\/docker.asc/);
  assert.match(written.values().next().value!, /Suites: noble/);
  assert.ok(commands.some((args) => args.includes("docker-compose-plugin")));
  assert.ok(!commands.some((args) => args.includes("remove") || args.includes("pull") || args.includes("upgrade")));
});

test("existing APT repository is retained and package failures stop installation", async () => {
  const commands: string[][] = [];
  await assert.rejects(
    installPackages(
      async (args) => {
        commands.push(args);
        return { code: 100, stdout: "" };
      },
      await inspectHost(host([])),
      {
        read: async () => "administrator-managed repository",
        write: async () => {
          assert.fail("must not replace administrator repository");
        },
      }
    ),
    /exit 100/
  );
  assert.deepEqual(commands, [["apt-get", "update"]]);
});
