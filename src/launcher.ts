import { mkdir, open, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { preflightDirectory } from "./files.ts";
import { instanceSettings } from "./instances.ts";
import { launch, type Launch } from "./launcher-process.ts";
import { LauncherDiagnostics } from "./launcher-diagnostics.ts";
import { runnerColorArgs } from "./console-color.ts";

// Stable container protocol: keep these values aligned with the runner image.
const RUNNER_BUSY = 75;
const RUNNER_IDLE = 76;
const RUNNER_FAILED = 77;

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
  const mode = dependencies.mode ?? (dependencies.scheduled ? undefined : "snapshot");
  await preflightDirectory(directory);
  if (dependencies.reboot && !dependencies.scheduled) throw new Error("--reboot requires --scheduled.");
  const startTime = (dependencies.now ?? new Date()).toISOString();
  const executionId = `${instance.name}-${startTime.replace(/\.\d{3}Z$/, "Z").replaceAll(":", "-")}`;
  const data = join(directory, "data");
  const runDirectory = join(data, "runs", executionId);
  await mkdir(join(data, "runs"), { recursive: true, mode: 0o700 });
  // Exclusive creation: this invocation must never reuse or delete another run's directory.
  await mkdir(runDirectory, { mode: 0o700 });
  const consoleFile = await open(join(runDirectory, "launcher.log"), "ax+", 0o600);
  let idle = false;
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
      RUNNER_HOST_BOOT_ID: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
      // Keep container file ownership aligned with this process, including manual runs.
      RUNNER_UID: String(process.getuid!()),
      RUNNER_GID: String(process.getgid!()),
    };
    if (mode !== undefined && mode !== "snapshot" && mode !== "delta") {
      await diagnostics.report("execution.finished", 2, "--mode must be snapshot or delta.", "arguments");
      return 2;
    }
    const options = { cwd: directory, env, consoleFd: consoleFile.fd };
    step = "image-pull";
    const policy = env.RUNNER_PULL_POLICY ?? "always";
    if (policy !== "always" && policy !== "never") {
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
        await diagnostics.report("execution.finished", code, "Adapter image pull failed.", step);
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
        ...(mode ? ["--mode", mode] : []),
        ...(dependencies.scheduled ? ["--scheduled"] : []),
        ...(dependencies.reboot ? ["--reboot"] : []),
      ],
      options
    );
    switch (code) {
      case 0:
        return 0;
      case RUNNER_FAILED:
        return 1; // The image saved terminal diagnostics and attempted its own upload.
      case RUNNER_IDLE:
        idle = true;
        return 0;
      case RUNNER_BUSY:
        if (dependencies.scheduled) {
          idle = true;
          return 0;
        }
    }
    await diagnostics.report(
      code === RUNNER_BUSY ? "execution.skipped" : "execution.finished",
      code,
      code === RUNNER_BUSY
        ? "Another container holds the adapter data lock; skipping this invocation."
        : "Adapter stopped before recording its result; see captured startup output.",
      code === RUNNER_BUSY ? "container-lock" : step
    );
    return code;
  } catch (error) {
    await diagnostics.report("execution.finished", 1, "Adapter launcher failed.", step, error);
    return 1;
  } finally {
    await consoleFile.close();
    if (idle) await rm(runDirectory, { recursive: true });
  }
}
