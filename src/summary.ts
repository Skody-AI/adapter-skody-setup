import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { chalk } from "zx";
import { apiKey, parseConfig, readEnv } from "./config.ts";
import { readExisting } from "./files.ts";
import { parseSchedule } from "./schedule.ts";
import type { Templates } from "./templates.ts";

export interface SetupStatus {
  outcome: "inspection" | "complete" | "failed";
  health: "not run" | "skipped" | "passed" | "failed";
  healthReason?: string;
  connectivity?: "passed" | "failed";
  connectivityForced?: boolean;
  pendingChanges: number;
  privateRegistry: boolean;
  phase?: string;
}

interface Entry {
  path: string;
  purpose: string;
  mode: number;
  directory?: boolean;
  optional?: boolean;
  validate?: (contents: string) => unknown;
  expected?: string;
}

/** Report installed paths without displaying configuration values or traversing run artifacts. */
export async function printSetupSummary(options: {
  instance: string;
  directory: string;
  cronPath: string;
  templates: Templates;
  status: SetupStatus;
  log(message: string): void;
}): Promise<void> {
  const { directory, cronPath, templates, status, log } = options;
  const applyCommand = `--instance ${options.instance} --apply`;
  const entries: Entry[] = [
    { path: "", mode: 0o755, directory: true, purpose: "Deployment directory" },
    { path: "config", mode: 0o700, directory: true, purpose: "Private ERP configuration" },
    { path: "secrets", mode: 0o700, directory: true, purpose: "Private integration key" },
    { path: "data", mode: 0o700, directory: true, purpose: "Persistent run data" },
    { path: ".docker", mode: 0o700, directory: true, purpose: "Docker client settings" },
    { path: "adapter-skody-setup", mode: 0o755, purpose: "Installed setup and launcher executable" },
    { path: "run.sh", mode: 0o755, purpose: "Launcher wrapper", expected: templates["run.sh"] },
    { path: "compose.yaml", mode: 0o644, purpose: "Container settings", expected: templates["compose.yaml"] },
    {
      path: "schedule.json",
      mode: 0o644,
      purpose: "Instance schedules and facility timezone",
      validate: parseSchedule,
    },
    { path: "cron.example", mode: 0o644, purpose: "Schedule reference; not the active schedule" },
    { path: ".env", mode: 0o600, purpose: "Edit for tenant URL, image and runtime settings", validate: readEnv },
    {
      path: "config/adapter.config.json",
      mode: 0o600,
      purpose: "Edit for ERP connection, credentials and facility timezone",
      validate: parseConfig,
    },
    { path: "secrets/skody-api-key", mode: 0o600, purpose: "Edit to replace the integration key", validate: apiKey },
    {
      path: ".docker/config.json",
      mode: 0o600,
      purpose: "Docker authentication; optional for public/local images",
      optional: !status.privateRegistry,
      validate: JSON.parse,
    },
  ].map((entry) => ({ ...entry, path: join(directory, entry.path) }));
  entries.push({ path: cronPath, mode: 0o644, purpose: "Active snapshot and delta schedules" });

  const healthWarning = status.outcome !== "failed" && status.health === "failed";
  const warning = healthWarning || (status.outcome !== "failed" && status.connectivityForced);
  const outcome = status.outcome.toUpperCase() + (warning ? " WITH WARNINGS" : "");
  const color = warning
    ? chalk.yellow
    : status.outcome === "failed"
      ? chalk.red
      : status.outcome === "complete"
        ? chalk.green
        : chalk.cyan;
  log("");
  log(chalk.bold(`Setup summary: ${color(outcome)}`));
  if (status.outcome === "failed" && status.phase) log(`Stopped during: ${chalk.red(status.phase)}`);
  if (status.outcome === "inspection")
    log(`${chalk.yellow(status.pendingChanges)} pending setup changes; no setup changes applied.`);
  if (status.connectivity)
    log(
      `Connectivity preflight: ${status.connectivity === "passed" ? chalk.green("PASSED") : chalk.red("FAILED")}${status.connectivityForced ? chalk.yellow(" (continued with --force)") : ""}`
    );
  log(chalk.dim("File status describes local files; ERP and Skody connectivity are checked separately."));
  const width = Math.max(...entries.map((entry) => entry.path.length));
  const unavailable = new Map<string, string>();
  for (const entry of entries) {
    let label = "PRESENT";
    let detail = entry.purpose;
    let paint = chalk.green;
    // Do not follow a missing, inaccessible or linked deployment directory when inspecting its children.
    const parent = unavailable.get(dirname(entry.path));
    if (parent) {
      label = parent === "MISSING" ? (entry.optional ? "OPTIONAL" : "MISSING") : "BLOCKED";
      paint = label === "BLOCKED" ? chalk.red : chalk.yellow;
    } else {
      try {
        const info = await lstat(entry.path);
        if (entry.directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) {
          label = "UNUSABLE";
          detail += "; expected an unlinked " + (entry.directory ? "directory" : "regular file");
          paint = chalk.red;
        } else {
          if (entry.validate || entry.expected !== undefined) {
            const contents = await readExisting(entry.path);
            if (contents === undefined) throw new Error("File disappeared.");
            if (entry.validate) {
              try {
                entry.validate(contents);
              } catch {
                label = "INVALID";
                detail += "; correct the file and rerun setup";
                paint = chalk.red;
              }
            }
            if (entry.expected !== undefined && contents !== entry.expected) {
              label = "DIFFERS";
              detail += "; follow the template upgrade instructions";
              paint = chalk.yellow;
            }
          }
          if ((info.mode & 0o7777) !== entry.mode) {
            if (label === "PRESENT") {
              label = "REPAIR";
              paint = chalk.yellow;
            }
            detail += `; permissions ${(info.mode & 0o7777).toString(8)}, expected ${entry.mode.toString(8)}`;
          }
        }
      } catch (error) {
        label =
          (error as NodeJS.ErrnoException).code === "ENOENT" ? (entry.optional ? "OPTIONAL" : "MISSING") : "UNREADABLE";
        paint = label === "UNREADABLE" ? chalk.red : chalk.yellow;
      }
    }
    if (entry.directory && ["MISSING", "UNUSABLE", "UNREADABLE", "BLOCKED"].includes(label))
      unavailable.set(entry.path, label);
    log(`  ${paint(label.padEnd(10))} ${chalk.cyan(entry.path.padEnd(width))}  ${chalk.dim(detail)}`);
  }
  const healthColor = status.health === "passed" ? chalk.green : status.health === "failed" ? chalk.red : chalk.yellow;
  log(`Runner health check: ${healthColor(status.health.toUpperCase())}`);
  if (status.healthReason) log(chalk.yellow(status.healthReason));
  if (healthWarning && status.outcome === "complete")
    log(
      chalk.yellow(
        "Installation is complete and schedules are enabled. Review the health-check output, correct configuration or restore access, then rerun setup to check again."
      )
    );
  if (status.health === "not run" || status.health === "skipped")
    log(
      `Run setup with ${chalk.cyan(applyCommand)} after correcting any reported issues to check ERP and Skody access.`
    );
  log(
    `To change configuration, edit the indicated files. Recheck with ${chalk.cyan(`--instance ${options.instance}`)}; apply pending setup changes with ${chalk.cyan(applyCommand)}.`
  );
}
