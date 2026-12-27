import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareAccount, asServiceUser } from "../src/account.ts";
import type { Run } from "../src/host.ts";

function host(exists: boolean, uid = "987", gid = "986") {
  const commands: string[][] = [];
  const run: Run = async (args) => {
    commands.push(args);
    if (args[0] === "useradd") exists = true;
    if (args[0] === "getent") return { code: exists ? 0 : 2, stdout: "" };
    if (args[0] === "id") return { code: 0, stdout: args[1] === "--user" ? uid : gid };
    return { code: 0, stdout: "" };
  };
  return { commands, run };
}

test("creates a non-login service account and uses its allocated UID and primary GID", async () => {
  const f = host(false);
  assert.deepEqual(await prepareAccount(f.run, "/opt/skody-adapter/instances/main", "skody-adapter-main"), {
    uid: 987,
    gid: 986,
  });
  assert.deepEqual(
    f.commands.find((args) => args[0] === "useradd"),
    [
      "useradd",
      "--system",
      "--user-group",
      "--no-create-home",
      "--home-dir",
      "/opt/skody-adapter/instances/main",
      "--shell",
      "/usr/sbin/nologin",
      "skody-adapter-main",
    ]
  );
  assert.deepEqual(f.commands.at(-1), ["usermod", "--append", "--groups", "docker", "skody-adapter-main"]);
});

test("reuses the account without changing its UID, primary GID or other group memberships", async () => {
  const f = host(true);
  await prepareAccount(f.run, "/opt/skody-adapter/instances/main", "skody-adapter-main");
  assert.ok(!f.commands.some((args) => args[0] === "useradd"));
  assert.ok(f.commands.some((args) => args.join(" ") === "groupadd --force docker"));
  assert.deepEqual(f.commands.at(-1), ["usermod", "--append", "--groups", "docker", "skody-adapter-main"]);
});

test("account lookup failures never create another user", async () => {
  const commands: string[][] = [];
  await assert.rejects(
    prepareAccount(
      async (args) => {
        commands.push(args);
        return { code: 1, stdout: "" };
      },
      "/opt/skody-adapter/instances/main",
      "skody-adapter-main"
    ),
    /Cannot look up/
  );
  assert.deepEqual(commands, [["getent", "passwd", "skody-adapter-main"]]);
});

for (const [uid, gid] of [
  ["0", "986"],
  ["987", "0"],
  ["", "986"],
  ["invalid", "986"],
]) {
  test(`rejects invalid/root account identity ${uid}:${gid} before granting Docker access`, async () => {
    const f = host(true, uid, gid);
    await assert.rejects(prepareAccount(f.run, "/opt/skody-adapter/instances/main", "skody-adapter-main"), /non-root/);
    assert.ok(!f.commands.some((args) => args[0] === "usermod"));
  });
}

test("service commands preserve arguments, credentials on stdin and deployment environment", async () => {
  const options = {
    cwd: "/opt/skody-adapter/instances/main",
    input: "secret\n",
    env: { DOCKER_CONFIG: "/opt/skody-adapter/.docker" },
  };
  const run: Run = async (args, actual) => {
    assert.deepEqual(args, [
      "runuser",
      "--user",
      "skody-adapter-main",
      "--",
      "docker",
      "login",
      "registry.azurecr.us",
      "--password-stdin",
    ]);
    assert.equal(actual, options);
    return { code: 17, stdout: "output" };
  };
  assert.deepEqual(
    await asServiceUser(run, "skody-adapter-main")(
      ["docker", "login", "registry.azurecr.us", "--password-stdin"],
      options
    ),
    {
      code: 17,
      stdout: "output",
    }
  );
});
