import { timezoneName } from "./config.ts";
import { validateSchedule } from "./cron-expression.ts";

// Setup validates and writes this file; only the updateable runner evaluates it.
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
