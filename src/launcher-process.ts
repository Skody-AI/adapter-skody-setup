import { $ } from "zx";
import { constants } from "node:os";
import { writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";

export interface LaunchOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  consoleFd: number;
  lockFd?: number;
  output?: (chunk: string | Buffer, stream: "stdout" | "stderr") => void;
}
export type Launch = (args: string[], options: LaunchOptions) => Promise<number>;

/** Decode split UTF-8 and color sequences without buffering entire output lines. */
function plainOutput(fd: number) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  return {
    write(chunk: string | Buffer) {
      const text = pending + (typeof chunk === "string" ? chunk : decoder.write(chunk));
      const escape = text.lastIndexOf("\u001b");
      const suffix = escape < 0 ? "" : text.slice(escape);
      pending = suffix.length <= 64 && /^\u001b(?:\[[0-?]*[ -/]*)?$/.test(suffix) ? suffix : "";
      const plain = stripVTControlCharacters(text.slice(0, text.length - pending.length));
      // A single writeSync can write only part of a chunk; writeFileSync completes it or throws.
      if (plain) writeFileSync(fd, plain);
    },
    end() {
      const plain = stripVTControlCharacters(decoder.end());
      if (plain) writeFileSync(fd, plain);
    },
  };
}

/** zx accepts custom stores; consume chunks immediately instead of retaining a run in memory. */
function streamingStore(consume: (chunk: string | Buffer) => void) {
  const store: Array<string | Buffer> = [];
  store.push = (...chunks) => {
    for (const chunk of chunks) consume(chunk);
    return 0;
  };
  return store;
}

/** Manual runs stream to the terminal; all runs keep a plain, bounded-memory console file. */
export const launch: Launch = async (args, options) => {
  const output =
    options.output ??
    ((chunk, stream) => {
      if (process.stdout.isTTY || process.stderr.isTTY) {
        writeFileSync(process[stream].fd, chunk);
      }
    });
  const plain = { stdout: plainOutput(options.consoleFd), stderr: plainOutput(options.consoleFd) };
  let outputError: unknown;
  let stop = () => {};
  const consume = (stream: "stdout" | "stderr") => (chunk: string | Buffer) => {
    if (outputError) return;
    try {
      plain[stream].write(chunk);
      output(chunk, stream);
    } catch (error) {
      outputError = error;
      stop();
    }
  };
  const child = $({
    cwd: options.cwd,
    env: options.env,
    detached: true,
    quiet: true,
    nothrow: true,
    stdio: ["ignore", "pipe", "pipe", options.lockFd ?? "ignore"],
    store: {
      stdout: streamingStore(consume("stdout")),
      stderr: streamingStore(consume("stderr")),
      stdall: streamingStore(() => {}),
    },
  })`exec ${args}`;
  // exec replaces zx's shell; keep cancellation on the same Linux process group.
  const forward = (signal: NodeJS.Signals) => {
    if (!child.pid || child.stage !== "running") return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH")
        writeFileSync(options.consoleFd, `Cannot forward ${signal} to ${args[0]}.\n`);
    }
  };
  const term = () => forward("SIGTERM");
  const interrupt = () => forward("SIGINT");
  stop = () => forward("SIGKILL");
  process.on("SIGTERM", term);
  process.on("SIGINT", interrupt);
  try {
    const result = await child;
    if (outputError) throw outputError;
    plain.stdout.end();
    plain.stderr.end();
    if (result.exitCode === null && !result.signal) throw result;
    return result.exitCode ?? (result.signal ? 128 + constants.signals[result.signal] : 1);
  } finally {
    process.off("SIGTERM", term);
    process.off("SIGINT", interrupt);
  }
};
