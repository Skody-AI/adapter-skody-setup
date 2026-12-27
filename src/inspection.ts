import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chalk } from "zx";
import { inspectAccount } from "./account.ts";
import { checked, type InstallPlan, type Run } from "./host.ts";
import type { FileOwner } from "./files.ts";

interface Inspection {
  directory: string;
  serviceUser: string;
  executable: string;
  rootOwner: FileOwner;
  run: Run;
  packages: InstallPlan;
  env?: Record<string, string>;
  registry?: string;
  registryCredentialsNeeded: boolean;
}

async function digest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Inspect installation state only. Never write files, contact a registry, or read run artifacts. */
export async function inspectSetup(options: Inspection): Promise<string[]> {
  const { directory, executable, rootOwner, run, packages, env, serviceUser } = options;
  const changes: string[] = [];
  if (packages.packages.length)
    changes.push(`Install missing packages: ${packages.packages.map((name) => chalk.cyan(name)).join(", ")}.`);

  const account = await inspectAccount(run, serviceUser);
  if (!account) changes.push(`Create the ${chalk.cyan(serviceUser)} service account and grant Docker access.`);
  else {
    const groups = await checked(run, ["id", "--groups", "--name", serviceUser]);
    if (!groups.split(/\s+/).includes("docker")) changes.push(`Add ${chalk.cyan(serviceUser)} to the docker group.`);
  }

  for (const service of ["docker.service", "cron.service"]) {
    const enabled = await run(["systemctl", "is-enabled", service]);
    if (enabled.code !== 0 || enabled.stdout.trim() !== "enabled")
      changes.push(`Enable ${chalk.cyan(service)} at boot.`);
    if ((await run(["systemctl", "is-active", service])).code !== 0) changes.push(`Start ${chalk.cyan(service)}.`);
  }

  // These are setup-owned paths; the contents of data/runs are deliberately excluded.
  const paths: Array<[string, number, FileOwner | undefined]> = [
    ["", 0o755, rootOwner],
    ["config", 0o700, account],
    ["secrets", 0o700, account],
    ["data", 0o700, account],
    [".docker", 0o700, account],
    ["adapter-skody-setup", 0o755, rootOwner],
    ["run.sh", 0o755, rootOwner],
    ["compose.yaml", 0o644, rootOwner],
    ["cron.example", 0o644, rootOwner],
    ["schedule.json", 0o644, rootOwner],
    [".env", 0o600, account],
    ["config/adapter.config.json", 0o600, account],
    ["secrets/skody-api-key", 0o600, account],
    ["run.lock", 0o600, account],
  ];
  if (options.registry) paths.push([".docker/config.json", 0o600, account]);
  for (const [name, mode, owner] of paths) {
    const path = join(directory, name);
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      changes.push(`Create ${chalk.cyan(path)}.`);
      continue;
    }
    // The launcher checks its lock after opening diagnostics; keep this check local to setup.
    if (name === "run.lock" && (!info.isFile() || info.nlink !== 1)) {
      throw new Error(`Expected a regular file without links: ${path}`);
    }
    if ((info.mode & 0o7777) !== mode || !owner || info.uid !== owner.uid || info.gid !== owner.gid) {
      changes.push(`Repair ownership or permissions: ${chalk.cyan(path)}.`);
    }
    // Compare bytes, not build timestamps; the downloaded release may already be installed.
    if (name === "adapter-skody-setup" && resolve(executable) !== resolve(path)) {
      if ((await digest(executable)) !== (await digest(path))) changes.push("Replace the installed setup executable.");
    }
  }

  if (env && (!account || env.RUNNER_UID !== String(account.uid) || env.RUNNER_GID !== String(account.gid))) {
    changes.push(
      `Update ${chalk.cyan("RUNNER_UID")} and ${chalk.cyan("RUNNER_GID")} in ${chalk.cyan(".env")} to match the service account.`
    );
  }
  if (options.registryCredentialsNeeded)
    changes.push(`Configure Docker credentials for ${chalk.cyan(options.registry)}.`);
  return changes;
}
