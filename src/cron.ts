import { lstat, mkdtemp, rename, rm, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { chalk } from "zx";
import { installFile, readExisting, type FileOwner } from "./files.ts";
import { validateSchedule } from "./cron-expression.ts";
import { parseSchedule, type Schedule } from "./schedule.ts";
export { validateSchedule } from "./cron-expression.ts";

export const defaultSnapshotSchedule = "0 1 * * *";
export const defaultDeltaSchedule = "5,25,45 * * * *";

export interface CronPlan {
  path: string;
  contents: string;
  schedulePath: string;
  schedule: Schedule;
  snapshotSchedule: string;
  deltaSchedule: string;
  changes: string[];
}

/** Ubuntu cron wakes the launcher; the launcher evaluates each facility's wall-clock schedule. */
export async function inspectCron(options: {
  path: string;
  directory: string;
  instance: string;
  serviceUser: string;
  timezone?: string;
  owner: FileOwner;
  snapshotSchedule?: string;
  deltaSchedule?: string;
  schedule?: string;
}): Promise<CronPlan> {
  if (
    options.schedule !== undefined &&
    options.snapshotSchedule !== undefined &&
    validateSchedule(options.schedule) !== validateSchedule(options.snapshotSchedule)
  )
    throw new Error("--schedule and --snapshot-schedule must agree; both configure snapshots.");
  const schedulePath = join(options.directory, "schedule.json");
  const previous = await readExisting(schedulePath);
  const existing = previous === undefined ? undefined : parseSchedule(previous);
  const snapshotSchedule = validateSchedule(
    options.snapshotSchedule ?? options.schedule ?? existing?.snapshotSchedule ?? defaultSnapshotSchedule
  );
  const deltaSchedule = validateSchedule(options.deltaSchedule ?? existing?.deltaSchedule ?? defaultDeltaSchedule);
  const schedule: Schedule = {
    version: 1,
    timezone: options.timezone ?? existing?.timezone ?? "UTC",
    snapshotSchedule,
    deltaSchedule,
  };
  const command = `${join(options.directory, "adapter-skody-setup")} run --instance ${options.instance}`;
  const contents = [
    `# Managed by Skody setup for instance ${options.instance}.`,
    "# Edit timing through setup or schedule.json. The launcher applies the facility timezone.",
    ...(["snapshot", "delta"] as const).map((mode) => {
      const expression = mode === "snapshot" ? snapshotSchedule : deltaSchedule;
      const reboot = expression === "@reboot";
      return `${reboot ? "@reboot" : "* * * * *"} ${options.serviceUser} ${command} --mode ${mode} --scheduled${reboot ? " --reboot" : ""}`;
    }),
    "",
  ].join("\n");
  const changes: string[] = [];
  for (const [path, expected] of [
    [options.path, contents],
    [schedulePath, `${JSON.stringify(schedule, null, 2)}\n`],
  ]) {
    const current = await readExisting(path);
    if (current !== expected) changes.push(`Update instance scheduling in ${chalk.cyan(path)}.`);
    if (current !== undefined) {
      const info = await lstat(path);
      if (info.uid !== options.owner.uid || info.gid !== options.owner.gid || (info.mode & 0o7777) !== 0o644)
        changes.push(`Repair ownership or permissions: ${chalk.cyan(path)}.`);
    }
  }
  return { path: options.path, contents, schedulePath, schedule, snapshotSchedule, deltaSchedule, changes };
}

/** Publish complete files so neither cron nor an active launcher can read a partial schedule. */
export async function installCron(plan: CronPlan, owner: FileOwner): Promise<void> {
  if (!plan.changes.length) return;
  for (const [path, contents] of [
    [plan.schedulePath, `${JSON.stringify(plan.schedule, null, 2)}\n`],
    [plan.path, plan.contents],
  ]) {
    const temporary = await mkdtemp(join(dirname(path), ".skody-adapter-"));
    try {
      const candidate = join(temporary, "schedule");
      await installFile(candidate, contents, 0o644, owner);
      const previous = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      const next = await lstat(candidate);
      if (previous && Math.floor(previous.mtimeMs / 1000) === Math.floor(next.mtimeMs / 1000))
        await utimes(candidate, next.atime, Math.floor(previous.mtimeMs / 1000) + 1);
      await rename(candidate, path);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}
