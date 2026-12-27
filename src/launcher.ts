import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { pullPolicy } from "./config.ts";
import { preflightDirectory } from "./files.ts";
import { instanceSettings } from "./instances.ts";
import { claimScheduledRun, dueRun } from "./schedule.ts";
import { launch, type Launch } from "./launcher-process.ts";
import { LauncherDiagnostics } from "./launcher-diagnostics.ts";
import { runnerColorArgs } from "./console-color.ts";

interface Dependencies {
  instance: string;
  directory?: string;
  mode?: string;
  scheduled?: boolean;
  reboot?: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  launch?: Launch;
  fetch?: typeof fetch;
}

/** One cron invocation. This path never prompts, installs packages, or changes configuration. */
export async function runAdapter(dependencies: Dependencies): Promise<number> {
  const instance = instanceSettings(dependencies.instance);
  if (process.getuid?.() === 0) {
    throw new Error(
      `Run this instance as ${instance.serviceUser}: sudo -u ${instance.serviceUser} ${instance.directory}/run.sh`
    );
  }
  const directory = resolve(dependencies.directory ?? instance.directory);
  const execute = dependencies.launch ?? launch;
  const mode = dependencies.mode ?? "snapshot";
  const label = mode === "delta" ? "Delta" : "Snapshot";
  await preflightDirectory(directory);
  if (dependencies.reboot && !dependencies.scheduled) throw new Error("--reboot requires --scheduled.");
  if (dependencies.scheduled && mode !== "snapshot" && mode !== "delta")
    throw new Error("--mode must be snapshot or delta.");
  const scheduled = dependencies.scheduled
    ? await dueRun(directory, mode as "snapshot" | "delta", dependencies.now ?? new Date(), dependencies.reboot)
    : undefined;
  if (dependencies.scheduled && !scheduled) return 0;
  const executionId = randomUUID();
  const startTime = new Date().toISOString();
  const data = join(directory, "data");
  const runs = join(data, "runs");
  const runDirectory = join(runs, executionId);
  await mkdir(runDirectory, { recursive: true, mode: 0o700 });
  const consoleFile = await open(join(runDirectory, "console.log"), "ax+", 0o600);
  let lock: FileHandle | undefined;
  let env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(dependencies.env ?? process.env).filter(([, value]) => value !== undefined)
  );
  const diagnostics = new LauncherDiagnostics({
    directory,
    executionId,
    startTime,
    mode: mode === "snapshot" || mode === "delta" ? mode : undefined,
    consoleFile,
    env: () => env,
    fetch: dependencies.fetch ?? fetch,
  });

  let step = "launcher";
  try {
    // The selected instance owns these settings; ambient values must not route it to another tenant.
    for (const key of Object.keys(env)) {
      if (key.startsWith("RUNNER_") || key.startsWith("COMPOSE_") || key === "SKODY_URL" || key === "ADAPTER_IMAGE")
        delete env[key];
    }
    env = {
      ...env,
      ...parseEnv(await readFile(join(directory, ".env"), "utf8")),
      DOCKER_CONFIG: join(directory, ".docker"),
      RUNNER_EXECUTION_ID: executionId,
      // Keep container file ownership aligned with this process, including manual runs.
      RUNNER_UID: String(process.getuid!()),
      RUNNER_GID: String(process.getgid!()),
    };
    if (mode !== "snapshot" && mode !== "delta") {
      await diagnostics.report("execution.finished", 2, "--mode must be snapshot or delta.", "arguments");
      return 2;
    }
    step = "launcher-lock";
    lock = await open(
      join(directory, "run.lock"),
      constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600
    );
    const options = { cwd: directory, env, consoleFd: consoleFile.fd, lockFd: lock.fd };
    // flock locks the inherited open-file description; this process keeps it open across pull/run.
    const lockCode = await execute(["flock", "--exclusive", "--nonblock", "--conflict-exit-code", "75", "3"], options);
    if (lockCode !== 0) {
      await diagnostics.report(
        lockCode === 75 ? "execution.skipped" : "execution.finished",
        lockCode,
        lockCode === 75
          ? "Another adapter execution is running; skipping this invocation."
          : "Cannot acquire the adapter launcher lock.",
        step
      );
      return lockCode;
    }
    if (scheduled && !(await claimScheduledRun(scheduled))) return 0;

    step = "image-pull";
    let policy;
    try {
      policy = pullPolicy(env.RUNNER_PULL_POLICY ?? "always");
    } catch {
      await diagnostics.report("execution.finished", 2, "RUNNER_PULL_POLICY must be always or never.", step);
      return 2;
    }
    const compose = [
      "docker",
      "compose",
      "--project-name",
      instance.projectName,
      "--env-file",
      ".env",
      "--file",
      "compose.yaml",
    ];
    if (policy === "always") {
      const code = await execute(
        ["timeout", "--kill-after=30s", "300s", ...compose, "pull", "--policy", "always", "adapter"],
        options
      );
      if (code !== 0) {
        await diagnostics.report("execution.finished", code, `${label} image pull failed.`, step);
        return code;
      }
    }
    step = "docker";
    const code = await execute(
      [
        ...compose,
        "run",
        "--rm",
        "--no-deps",
        "--pull",
        "never",
        "-T",
        ...runnerColorArgs(env),
        "adapter",
        "--mode",
        mode,
      ],
      options
    );
    if (code === 0) {
      await diagnostics.report("launcher.finished", 0, `${label} launcher completed.`, step);
      return 0;
    }
    if (await diagnostics.finished()) return code;
    await diagnostics.report(
      code === 75 ? "execution.skipped" : "launcher.error",
      code,
      code === 75
        ? "Another container holds the adapter data lock; skipping this invocation."
        : `${label} launcher failed; see captured startup output.`,
      code === 75 ? "container-lock" : step
    );
    return code;
  } catch (error) {
    await diagnostics.report(
      step === "docker" ? "launcher.error" : "execution.finished",
      1,
      `${label} launcher failed.`,
      step,
      error
    );
    return 1;
  } finally {
    await lock?.close();
    await consoleFile.close();
  }
}
