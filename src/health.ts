import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { chalk } from "zx";
import { asServiceUser, inspectAccount } from "./account.ts";
import { runnerColorArgs } from "./console-color.ts";
import type { Run } from "./host.ts";
import type { SetupStatus } from "./summary.ts";

interface HealthOptions {
  directory: string;
  serviceUser: string;
  projectName: string;
  run: Run;
  log(message: string): void;
  status: SetupStatus;
}

function dockerOptions(directory: string, projectName: string) {
  return { cwd: directory, env: { DOCKER_CONFIG: join(directory, ".docker"), COMPOSE_PROJECT_NAME: projectName } };
}

function compose(projectName: string): string[] {
  return ["docker", "compose", "--project-name", projectName, "--env-file", ".env", "--file", "compose.yaml"];
}

/** Inspection uses only installed inputs and a local image; never provision or repair prerequisites. */
export async function inspectionHealthPrerequisite(
  options: HealthOptions,
  env: Record<string, string> | undefined
): Promise<string | undefined> {
  const { directory, serviceUser, projectName, run } = options;
  for (const name of [
    ".env",
    "compose.yaml",
    "schedule.json",
    "config/adapter.config.json",
    "secrets/skody-api-key",
    "data",
    ".docker",
  ]) {
    try {
      await lstat(join(directory, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return `Missing installed path: ${join(directory, name)}.`;
    }
  }
  const account = await inspectAccount(run, serviceUser);
  if (!account) return `Service account ${serviceUser} is not installed.`;
  if (!env || env.RUNNER_UID !== String(account.uid) || env.RUNNER_GID !== String(account.gid))
    return "Installed RUNNER_UID and RUNNER_GID must match the service account; rerun with --apply to repair them.";
  const serviceRun = asServiceUser(run, serviceUser);
  const probes: Array<[string[], string]> = [
    [["docker", "--host", "unix:///var/run/docker.sock", "info"], `Docker is unavailable to ${serviceUser}.`],
    [[...compose(projectName), "config", "--quiet"], "Installed Docker Compose configuration is not usable."],
    [
      ["docker", "image", "inspect", env.ADAPTER_IMAGE],
      `Runner image ${env.ADAPTER_IMAGE} is not available locally; inspection does not pull images.`,
    ],
  ];
  for (const [command, reason] of probes) {
    try {
      const result = await serviceRun(
        ["timeout", "--kill-after=5s", "15s", ...command],
        dockerOptions(directory, projectName)
      );
      if (result.code !== 0) return reason;
    } catch {
      return reason;
    }
  }
}

/** External availability is a warning after installation and during inspection. */
export async function checkInstalledRunner(options: HealthOptions): Promise<void> {
  const { directory, serviceUser, projectName, run, status, log } = options;
  log("Checking the runner container: configuration, storage, ERP access, and Skody API access.");
  status.health = "failed";
  let result;
  try {
    result = await asServiceUser(run, serviceUser)(
      [
        "timeout",
        "--kill-after=30s",
        "90s",
        ...compose(projectName),
        "run",
        "--rm",
        "--no-deps",
        "--pull",
        "never",
        "-T",
        ...runnerColorArgs(),
        "adapter",
        "--check",
      ],
      { ...dockerOptions(directory, projectName), inherit: true }
    );
  } catch {
    log(chalk.yellow("Runner health check could not run. Check Docker access and retry."));
    return;
  }
  if (result.code !== 0) {
    log(`${chalk.yellow("Runner health check failed")} (exit ${chalk.cyan(result.code)}).`);
    return;
  }
  status.health = "passed";
  log(chalk.green("Runner health check passed."));
}
