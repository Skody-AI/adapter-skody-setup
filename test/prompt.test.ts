import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promptTimezone } from "../src/prompt.ts";

const directory = resolve(".agent/temp/prompt-test");
await mkdir(directory, { recursive: true });
const moduleUrl = JSON.stringify(pathToFileURL(resolve("src/prompt.ts")).href);

async function terminal(t: TestContext, name: string, source: string, marker: string, answers: string[]) {
  const fixture = resolve(directory, `${name}.ts`);
  await writeFile(fixture, source);
  // util-linux script gives the child a PTY; the installer itself is never invoked.
  const command = [process.execPath, fixture].map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(" ");
  const child = spawn("script", ["--quiet", "--return", "--command", command, "/dev/null"], { stdio: "pipe" });
  t.after(() => child.kill());
  let output = "";
  let answered = 0;
  let consumed = 0;
  child.stdout.on("data", (data) => {
    output += data;
    const position = output.indexOf(marker, consumed);
    if (answered < answers.length && position >= 0) {
      consumed = position + marker.length;
      child.stdin.write(answers[answered++] + "\n");
    }
  });
  child.stderr.on("data", (data) => {
    output += data;
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  assert.equal(code, 0, output);
  assert.equal(answered, answers.length, output);
  return output;
}

test("a real terminal does not echo secret input", { timeout: 10_000 }, async (t) => {
  const output = await terminal(
    t,
    "secret",
    `import { prompt } from ${moduleUrl};
const answer = await prompt("Hidden value", undefined, true);
console.log("length=" + answer.length);`,
    "Hidden value: ",
    ["never-echo-this-secret"]
  );
  assert.match(output, /length=22/);
  assert.doesNotMatch(output, /never-echo-this-secret/);
});

test("timezone numbers select US zones without defaulting to the VM timezone", async () => {
  for (const [answer, expected] of [
    ["2", "America/Chicago"],
    ["5", "America/Phoenix"],
    ["8", "Pacific/Honolulu"],
  ]) {
    const result = await promptTimezone(async (label, fallback) => {
      assert.match(label, /1\. Eastern - America\/New_York/);
      assert.match(label, /8\. Hawaii - Pacific\/Honolulu/);
      assert.match(label, /Enter a number or a full IANA timezone/);
      assert.equal(fallback, undefined);
      return answer;
    });
    assert.equal(result, expected);
  }
});

test("free-form timezones accept non-US names, surrounding spaces and aliases", async () => {
  assert.equal(await promptTimezone(async () => " Europe/London "), "Europe/London");
  // Node and Bun can preserve or resolve the alias; both return a valid zone with normalized casing.
  assert.ok(["America/New_York", "US/Eastern"].includes(await promptTimezone(async () => "us/eastern")));
  assert.equal(await promptTimezone(async () => "UTC"), "UTC");
});

test("invalid timezone entries repeat the prompt until a valid selection", async () => {
  const answers = ["", "0", "9", "2.5", "not/a/timezone", "+01:00", " 4 "];
  let attempt = 0;
  const result = await promptTimezone(async (label) => {
    assert.ok(attempt < answers.length, "prompt did not accept a valid selection");
    if (attempt > 0) assert.match(label, /Invalid timezone/);
    return answers[attempt++];
  });
  assert.equal(result, "America/Los_Angeles");
  assert.equal(attempt, answers.length);
});

test("cancellation and closed input stop the timezone prompt instead of retrying", async () => {
  for (const message of ["Setup cancelled.", "Input closed; setup cancelled."]) {
    const error = new Error(message);
    let attempts = 0;
    await assert.rejects(
      promptTimezone(async () => {
        attempts++;
        throw error;
      }),
      (caught) => caught === error
    );
    assert.equal(attempts, 1);
  }
});

test("a real terminal retries invalid timezones and accepts a typed IANA name", { timeout: 10_000 }, async (t) => {
  const output = await terminal(
    t,
    "timezone",
    `import { prompt, promptTimezone } from ${moduleUrl};
console.log("timezone=" + await promptTimezone(prompt));`,
    "Enter a number or a full IANA timezone (e.g. Europe/London): ",
    ["", "not/a/timezone", "Europe/London"]
  );
  assert.match(output, /Invalid timezone/);
  assert.match(output, /timezone=Europe\/London/);
});
