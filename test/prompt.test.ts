import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const directory = resolve(".agent/temp/prompt-test");
await mkdir(directory, { recursive: true });
const fixture = resolve(directory, "prompt.ts");
await writeFile(
  fixture,
  `import { prompt } from ${JSON.stringify(pathToFileURL(resolve("src/prompt.ts")).href)};
const answer = await prompt("Hidden value", undefined, true);
console.log("length=" + answer.length);
`
);

test("a real terminal does not echo secret input", { timeout: 10_000 }, async () => {
  // util-linux script gives the child a PTY; the installer itself is never invoked.
  const command = [process.execPath, fixture].map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(" ");
  const child = spawn("script", ["--quiet", "--return", "--command", command, "/dev/null"], { stdio: "pipe" });
  let output = "";
  let sent = false;
  child.stdout.on("data", (data) => {
    output += data;
    if (!sent && output.includes("Hidden value: ")) {
      sent = true;
      child.stdin.write("never-echo-this-secret\n");
    }
  });
  child.stderr.on("data", (data) => {
    output += data;
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  assert.equal(code, 0, output);
  assert.ok(sent);
  assert.match(output, /length=22/);
  assert.doesNotMatch(output, /never-echo-this-secret/);
});
