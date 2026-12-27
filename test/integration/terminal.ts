import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";

/** Give docker exec a real terminal, answering only after each prompt has appeared. */
export async function terminal(options: {
  command: string[];
  answers: Array<{ prompt: string; input: string }>;
  log: string;
}): Promise<{ code: number | null; output: string }> {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const child = spawn(
    "script",
    ["--quiet", "--return", "--flush", "--command", options.command.map(quote).join(" "), "/dev/null"],
    { stdio: "pipe", detached: true }
  );
  let output = "";
  let next = 0;
  let cursor = 0;
  let timedOut = false;
  const receive = (part: Buffer) => {
    output += part.toString();
    if (next === options.answers.length) return;
    // Strip the accumulated output so escape sequences split across chunks remain valid.
    const plain = stripVTControlCharacters(output);
    while (next < options.answers.length) {
      const answer = options.answers[next];
      const index = plain.indexOf(answer.prompt, cursor);
      if (index < 0) break;
      cursor = index + answer.prompt.length;
      next++;
      child.stdin.write(answer.input);
    }
  };
  child.stdout.on("data", receive);
  child.stderr.on("data", receive);
  child.stdin.on("error", () => {}); // An early exit is reported below, with its terminal transcript.
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  }, 120_000);
  let code: number | null;
  try {
    code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timer);
    await writeFile(options.log, output, { mode: 0o600 });
  }
  assert.equal(timedOut, false, `Terminal command timed out; see ${options.log}`);
  assert.equal(next, options.answers.length, `Missing terminal prompt ${next + 1}; see ${options.log}`);
  return { code, output: stripVTControlCharacters(output) };
}
