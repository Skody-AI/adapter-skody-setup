import { $ } from "zx";
import { constants } from "node:os";
import { writeSync } from "node:fs";

export interface LaunchOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  consoleFd: number;
  lockFd?: number;
}
export type Launch = (args: string[], options: LaunchOptions) => Promise<number>;

/** Stream directly to the run's console file, without buffering Docker output in memory. */
export const launch: Launch = async (args, options) => {
  const child = $({
    cwd: options.cwd,
    env: options.env,
    detached: true,
    quiet: true,
    nothrow: true,
    stdio: ["ignore", options.consoleFd, options.consoleFd, options.lockFd ?? "ignore"],
  })`exec ${args}`;
  // exec replaces zx's shell; keep cancellation on the same Linux process group.
  const forward = (signal: NodeJS.Signals) => {
    if (!child.pid || child.stage !== "running") return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH")
        writeSync(options.consoleFd, `Cannot forward ${signal} to ${args[0]}.\n`);
    }
  };
  const term = () => forward("SIGTERM");
  const interrupt = () => forward("SIGINT");
  process.on("SIGTERM", term);
  process.on("SIGINT", interrupt);
  try {
    const result = await child;
    if (result.exitCode === null && !result.signal) throw result;
    return result.exitCode ?? (result.signal ? 128 + constants.signals[result.signal] : 1);
  } finally {
    process.off("SIGTERM", term);
    process.off("SIGINT", interrupt);
  }
};
