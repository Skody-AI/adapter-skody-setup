import { lstat, mkdtemp, rename, rm, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { serviceUser } from "./account.ts";
import { installFile, readExisting, type FileOwner } from "./files.ts";

export const cronPath = "/etc/cron.d/skody-adapter";
export const defaultSchedule = "*/20 * * * *";

export interface CronPlan {
  path: string;
  contents: string;
  schedule: string;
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
  schedule?: string;
}): Promise<CronPlan> {
  const { path, directory, owner } = options;
  const current = await readExisting(path);
  const lines = current === undefined ? [] : current.split(/\r?\n/);
  const jobs = lines.flatMap((line, index) => {
    const text = line.trim();
    if (!text || text.startsWith("#") || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(text)) return [];
    return [{ text, index }];
  });
  if (jobs.length > 1) throw new Error(`${path} must contain one runner job. Remove duplicate or unrelated entries.`);

  const command = `${join(directory, "adapter-skody-setup")} run`;
  const previous = jobs[0];
  let existingSchedule: string | undefined;
  let user: string | undefined;
  let existingCommand = command;
  if (previous) {
    const fields = previous.text.split(/\s+/);
    const count = fields[0].startsWith("@") ? 1 : 5;
    existingSchedule = fields.slice(0, count).join(" ");
    user = fields[count];
    existingCommand = fields.slice(count + 1).join(" ");
    if (![command, join(directory, "run.sh")].includes(existingCommand)) {
      throw new Error(
        `${path} must invoke ${command} or ${join(directory, "run.sh")}. Fix the entry before applying setup.`
      );
    }
  }
  const schedule = validateSchedule(options.schedule ?? existingSchedule ?? defaultSchedule);

  const changes: string[] = [];
  if (!previous) changes.push(`Install cron schedule ${schedule} in ${path} (VM timezone).`);
  else {
    if (schedule !== existingSchedule) changes.push(`Change cron schedule to ${schedule} (VM timezone).`);
    if (user !== serviceUser) changes.push(`Run the cron job as ${serviceUser}, replacing ${user}.`);
  }

  if (previous && (schedule !== existingSchedule || user !== serviceUser)) {
    lines[previous.index] = `${schedule} ${serviceUser} ${existingCommand}`;
  } else if (!previous) {
    lines.push(`${schedule} ${serviceUser} ${command}`);
  }
  const contents = `${lines.join("\n").trimEnd()}\n`;
  if (current !== undefined) {
    const info = await lstat(path);
    if (info.uid !== owner.uid || info.gid !== owner.gid || (info.mode & 0o7777) !== 0o644) {
      changes.push(`Repair ownership or permissions: ${path}.`);
    }
    if (current !== contents && !changes.length) changes.push(`Normalize line endings in ${path}.`);
  }
  return { path, contents, schedule, changes };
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
