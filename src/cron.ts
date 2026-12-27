import { lstat, mkdtemp, rename, rm, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { chalk } from "zx";
import { serviceUser } from "./account.ts";
import { installFile, readExisting, type FileOwner } from "./files.ts";

export const cronPath = "/etc/cron.d/skody-adapter";
export const defaultSnapshotSchedule = "0 1 * * *";
// Offset delta starts from the default 01:00 snapshot; long runs still share the overlap lock.
export const defaultDeltaSchedule = "5,25,45 * * * *";

export interface CronPlan {
  path: string;
  contents: string;
  snapshotSchedule: string;
  deltaSchedule: string;
  changes: string[];
}

/** Validate Ubuntu's five-field syntax without installing cron or writing a user crontab. */
export function validateSchedule(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value.replaceAll("\t", ""))) throw new Error("Cron schedule must be one line.");
  const fields = value.trim().split(/[ \t]+/);
  if (
    fields.length === 1 &&
    ["@reboot", "@yearly", "@annually", "@monthly", "@weekly", "@daily", "@midnight", "@hourly"].includes(fields[0])
  ) {
    return fields[0];
  }
  if (fields.length !== 5) throw new Error("Invalid cron schedule: use five time fields or a supported @nickname.");
  const limits = [
    { name: "minute", min: 0, max: 59, names: [] },
    { name: "hour", min: 0, max: 23, names: [] },
    { name: "day of month", min: 1, max: 31, names: [] },
    {
      name: "month",
      min: 1,
      max: 12,
      names: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"],
    },
    { name: "day of week", min: 0, max: 7, names: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] },
  ];
  for (const [index, field] of fields.entries()) {
    const { name, min, max, names } = limits[index];
    const invalid = () => new Error(`Invalid cron schedule: check the ${name} field (${min}-${max}).`);
    const number = (text: string): number => {
      const named = names.indexOf(text.toLowerCase());
      const value = /^\d+$/.test(text) ? Number(text) : named < 0 ? NaN : named + min;
      if (!Number.isInteger(value) || value < min || value > max) throw invalid();
      return value;
    };
    for (const part of field.split(",")) {
      // Steps apply to a range or *, not a single value. Keep cron's day-field semantics intact.
      const match = /^(\*|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)?)(?:\/(\d+))?$/.exec(part);
      if (!match) throw invalid();
      const [, span, step] = match;
      if (
        step !== undefined &&
        (Number(step) < 1 || Number(step) > 2_147_483_647 || (span !== "*" && !span.includes("-")))
      )
        throw invalid();
      if (span === "*") continue;
      const [from, to] = span.split("-");
      const first = number(from);
      if (to !== undefined && first > number(to)) throw invalid();
    }
  }
  return fields.join(" ");
}

/** Inspect only our system cron file; preserve the customer's timing, comments and environment. */
export async function inspectCron(options: {
  path: string;
  directory: string;
  owner: FileOwner;
  snapshotSchedule?: string;
  deltaSchedule?: string;
  /** Compatibility alias for the snapshot schedule. */
  schedule?: string;
}): Promise<CronPlan> {
  const { path, directory, owner } = options;
  if (
    options.schedule !== undefined &&
    options.snapshotSchedule !== undefined &&
    validateSchedule(options.schedule) !== validateSchedule(options.snapshotSchedule)
  ) {
    throw new Error("--schedule and --snapshot-schedule must agree; both configure snapshots.");
  }
  const current = await readExisting(path);
  const lines =
    current === undefined
      ? []
      : current
          .split(/\r?\n/)
          .map((line) =>
            line === "# Delta disabled until the runner and API support incremental publication."
              ? "# Delta execution is controlled by Skody's deltaEnabled flag."
              : line
          );
  const command = `${join(directory, "adapter-skody-setup")} run`;
  const commands = [command, join(directory, "run.sh")];
  const jobs = lines.flatMap((line, index) => {
    let text = line.trim();
    if (!text || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(text)) return [];
    const disabled = text.startsWith("#");
    if (disabled) text = text.slice(1).trim();
    const fields = text.split(/\s+/);
    const count = fields[0].startsWith("@") ? 1 : 5;
    const invocation = fields.slice(count + 1).join(" ");
    const mode = invocation.endsWith(" --mode delta") ? "delta" : "snapshot";
    const base = commands.find((value) => invocation === value || invocation === `${value} --mode ${mode}`);
    // Preserve timing when upgrading a previously commented delta entry.
    if (disabled && (!base || mode !== "delta")) return [];
    if (!base) {
      throw new Error(
        `${path} must invoke ${command} or ${commands[1]}, optionally with --mode snapshot or --mode delta.`
      );
    }
    return [
      { index, mode, base, invocation, disabled, schedule: fields.slice(0, count).join(" "), user: fields[count] },
    ];
  });
  for (const mode of ["snapshot", "delta"]) {
    if (jobs.filter((job) => job.mode === mode).length > 1) {
      throw new Error(`${path} must contain at most one ${mode} entry. Remove duplicate entries.`);
    }
  }
  const snapshot = jobs.find((job) => job.mode === "snapshot");
  const delta = jobs.find((job) => job.mode === "delta");
  const snapshotSchedule = validateSchedule(
    options.snapshotSchedule ?? options.schedule ?? snapshot?.schedule ?? defaultSnapshotSchedule
  );
  const deltaSchedule = validateSchedule(options.deltaSchedule ?? delta?.schedule ?? defaultDeltaSchedule);

  const changes: string[] = [];
  if (!snapshot)
    changes.push(
      `Install cron schedule ${chalk.cyan(snapshotSchedule)} for snapshots in ${chalk.cyan(path)} (VM timezone).`
    );
  else {
    if (snapshotSchedule !== snapshot.schedule)
      changes.push(`Change cron schedule to ${chalk.cyan(snapshotSchedule)} for snapshots (VM timezone).`);
    if (snapshot.user !== serviceUser)
      changes.push(`Run the cron job as ${chalk.cyan(serviceUser)}, replacing ${chalk.cyan(snapshot.user)}.`);
    if (snapshot.invocation === snapshot.base) changes.push("Make the snapshot cron mode explicit.");
  }

  const snapshotLine = `${snapshotSchedule} ${serviceUser} ${snapshot?.base ?? command} --mode snapshot`;
  if (snapshot) {
    if (changes.length) lines[snapshot.index] = snapshotLine;
  } else lines.push(snapshotLine);

  const deltaLine = `${deltaSchedule} ${serviceUser} ${delta?.base ?? command} --mode delta`;
  if (!delta) {
    changes.push(
      `Install delta cron schedule ${chalk.cyan(deltaSchedule)}; the runner checks Skody's deltaEnabled flag.`
    );
    lines.push("# Delta execution is controlled by Skody's deltaEnabled flag.", deltaLine);
  } else if (delta.disabled || deltaSchedule !== delta.schedule || delta.user !== serviceUser) {
    changes.push(
      `${delta.disabled ? "Enable" : "Update"} delta cron schedule ${chalk.cyan(deltaSchedule)} (VM timezone).`
    );
    lines[delta.index] = deltaLine;
  }
  const contents = `${lines.join("\n").trimEnd()}\n`;
  if (current !== undefined) {
    const info = await lstat(path);
    if (info.uid !== owner.uid || info.gid !== owner.gid || (info.mode & 0o7777) !== 0o644) {
      changes.push(`Repair ownership or permissions: ${chalk.cyan(path)}.`);
    }
    if (current !== contents && !changes.length) changes.push(`Normalize line endings in ${chalk.cyan(path)}.`);
  }
  return { path, contents, snapshotSchedule, deltaSchedule, changes };
}

/** Publish a complete root-owned file; cron notices the directory change without a restart. */
export async function installCron(plan: CronPlan, owner: FileOwner): Promise<void> {
  if (!plan.changes.length) return;
  // Hidden staging directories are ignored by cron. Rename keeps it from reading a partial entry.
  const temporary = await mkdtemp(join(dirname(plan.path), ".skody-adapter-"));
  try {
    const candidate = join(temporary, "schedule");
    await installFile(candidate, plan.contents, 0o644, owner);
    const previous = await lstat(plan.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const next = await lstat(candidate);
    // Ubuntu cron caches file timestamps to the second, including when files are replaced.
    if (previous && Math.floor(previous.mtimeMs / 1000) === Math.floor(next.mtimeMs / 1000)) {
      await utimes(candidate, next.atime, Math.floor(previous.mtimeMs / 1000) + 1);
    }
    await rename(candidate, plan.path);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
