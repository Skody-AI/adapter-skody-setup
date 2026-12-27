import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { instanceName, instanceSettings, selectInstance } from "../src/instances.ts";

test("names are safe and all per-instance identities are distinct", () => {
  const east = instanceSettings("east");
  const west = instanceSettings("west");
  assert.equal(east.directory, "/opt/skody-adapter/instances/east");
  assert.equal(east.serviceUser, "skody-adapter-east");
  for (const key of ["directory", "serviceUser", "projectName", "cronPath"] as const)
    assert.notEqual(east[key], west[key]);
  assert.equal(instanceSettings("a".repeat(18)).serviceUser.length, 32);
  for (const name of ["", ".", "..", "../east", "UPPER", "name space", "a\n", "a;id", "-east", "0east", "a".repeat(19)])
    assert.throws(() => instanceName(name), /Instance name/);
});

test("unattended setup requires a name and explicit names skip prompts", async () => {
  const options = {
    interactive: false,
    log() {},
    ask: async () => {
      throw new Error("Unexpected prompt");
    },
  };
  await assert.rejects(selectInstance(undefined, options), /--instance/);
  assert.equal(await selectInstance("east", options), "east");
  await assert.rejects(selectInstance("../east", options), /Instance name/);
});

test("first run requests a valid name; later runs offer selection or addition without writing", async (t) => {
  const temporary = resolve(".agent/temp/instances-tests");
  await mkdir(temporary, { recursive: true });
  const root = await mkdtemp(join(temporary, "instances-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let answers = ["../bad", "east"];
  const messages: string[] = [];
  const options = {
    root,
    interactive: true,
    log(message: string) {
      messages.push(message);
    },
    ask: async () => answers.shift()!,
  };
  assert.equal(await selectInstance(undefined, options), "east");
  assert.deepEqual(await readdir(root), []);
  await mkdir(join(root, "east"));
  answers = ["1"];
  assert.equal(await selectInstance(undefined, options), "east");
  answers = ["2", "east", "west"];
  assert.equal(await selectInstance(undefined, options), "west");
  assert.ok(messages.some((message) => message.includes("Add new instance")));
  assert.ok(messages.some((message) => message.includes("already exists")));
  assert.deepEqual(await readdir(root), ["east"]);
});
