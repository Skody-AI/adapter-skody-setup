import { dirname, join } from "node:path";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { timezoneName } from "./config.ts";
import { installFile, readExisting } from "./files.ts";
import { validateSchedule } from "./cron-expression.ts";

export interface Schedule {
  version: 1;
  timezone: string;
  snapshotSchedule: string;
  deltaSchedule: string;
}

export function parseSchedule(contents: string): Schedule {
  const value = JSON.parse(contents);
  if (!value || value.version !== 1) throw new Error("schedule.json must declare version 1.");
  for (const field of ["snapshotSchedule", "deltaSchedule"] as const)
    if (typeof value[field] !== "string") throw new Error(`schedule.json requires ${field}.`);
  return {
    version: 1,
    timezone: timezoneName(value.timezone),
    snapshotSchedule: validateSchedule(value.snapshotSchedule),
    deltaSchedule: validateSchedule(value.deltaSchedule),
  };
}

const aliases: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};
const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function matches(field: string, value: number, min: number, max: number, names: string[] = []): boolean {
  const number = (text: string) => (/^\d+$/.test(text) ? Number(text) : names.indexOf(text.toLowerCase()) + min);
  return field.split(",").some((part) => {
    const [span, stepText] = part.split("/");
    const step = Number(stepText ?? 1);
    const [first, last] = span === "*" ? [min, max] : span.split("-").map(number);
    const includes = (candidate: number) =>
      candidate >= first && candidate <= (last ?? first) && (candidate - first) % step === 0;
    return includes(value) || (max === 7 && value === 0 && includes(7));
  });
}

/** Evaluate wall-clock time in the facility's zone, independent of the host's timezone. */
export function scheduledMinute(expression: string, timezone: string, now: Date): string | undefined {
  expression = validateSchedule(expression);
  if (expression === "@reboot") return undefined;
  const fields = (aliases[expression] ?? expression).split(" ");
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezoneName(timezone),
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value])
  );
  const dayOfMonth = matches(fields[2], Number(parts.day), 1, 31);
  const dayOfWeek = matches(fields[4], days.indexOf(parts.weekday.toLowerCase()), 0, 7, days);
  // Vixie cron uses OR when both day fields are restricted, otherwise AND.
  const dayMatches =
    fields[2].startsWith("*") || fields[4].startsWith("*") ? dayOfMonth && dayOfWeek : dayOfMonth || dayOfWeek;
  if (
    !dayMatches ||
    !matches(fields[0], Number(parts.minute), 0, 59) ||
    !matches(fields[1], Number(parts.hour), 0, 23) ||
    !matches(fields[3], Number(parts.month), 1, 12, months)
  )
    return undefined;
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export interface ScheduledRun {
  key: string;
  minute: string;
  path: string;
}

/** Not-due invocations never create diagnostics, pull images, or contact the tenant. */
export async function dueRun(
  directory: string,
  mode: "snapshot" | "delta",
  now: Date,
  reboot = false
): Promise<ScheduledRun | undefined> {
  const contents = await readExisting(join(directory, "schedule.json"));
  if (contents === undefined) throw new Error("Missing schedule.json. Rerun setup --apply for this instance.");
  const schedule = parseSchedule(contents);
  const expression = mode === "snapshot" ? schedule.snapshotSchedule : schedule.deltaSchedule;
  if (reboot !== (expression === "@reboot")) return undefined;
  const minute = reboot
    ? (await readExisting("/proc/sys/kernel/random/boot_id"))?.trim()
    : scheduledMinute(expression, schedule.timezone, now);
  if (!minute) return undefined;
  return { key: `${schedule.timezone}:${expression}`, minute, path: join(directory, "data", `.schedule-${mode}.json`) };
}

/** Called under the instance's existing launcher lock. Avoid duplicate minutes and repeated DST hours. */
export async function claimScheduledRun(run: ScheduledRun): Promise<boolean> {
  const previous = await readExisting(run.path);
  if (previous !== undefined) {
    const value = JSON.parse(previous);
    if (
      value.key === run.key &&
      (run.key.endsWith(":@reboot") ? value.minute === run.minute : value.minute >= run.minute)
    )
      return false;
  }
  const temporary = await mkdtemp(join(dirname(run.path), ".schedule-"));
  try {
    const candidate = join(temporary, "last.json");
    await installFile(candidate, `${JSON.stringify({ key: run.key, minute: run.minute })}\n`, 0o600, {
      uid: process.getuid!(),
      gid: process.getgid!(),
    });
    await rename(candidate, run.path);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return true;
}
