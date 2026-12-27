import { parseArgs } from "node:util";
import { chalk } from "zx";
import { checkPlatform, run } from "./host.ts";
import { prompt } from "./prompt.ts";
import { setup } from "./setup.ts";
import { loadTemplates } from "./templates.ts";
import { runAdapter } from "./launcher.ts";

declare const BUILD_IDENTITY: { revision: string; builtAt: string; commitDate: string; dirty?: boolean } | undefined;
// Defined only by the executable compiler; a source bundle must not install the host's runtime binary.
declare const BUILD_STANDALONE: boolean | undefined;

// zx's Chalk version predates NO_COLOR support; honor the same opt-out as the runner.
if (process.env.NO_COLOR !== undefined) chalk.level = 0;

const help = `Skody adapter setup — Ubuntu Server 24.04 LTS

Usage: sudo ./adapter-skody-setup [options]
       sudo -u skody-adapter /opt/skody-adapter/adapter-skody-setup run [--mode snapshot|delta] [--directory <path>]

By default, inspect the installation and report pending changes without prompts
or changes. Rerun with --apply to install missing packages, set the VM timezone from
the shop's IANA_TIMEZONE, enable Docker/cron at boot, and create the service account
and deployment files. Existing configuration
is reused; --apply prompts for missing settings and secrets.

  --apply               Apply setup changes; omitted means inspection only
  --config <path>        Import an existing adapter.config.json instead of prompting
  --api-key-file <path>  Read the integration key from a file instead of prompting
  --skody-url <url>      Skody tenant base URL (with https://)
  --image <reference>    Supplied ACR image (default: canonical/runner:stable in Skody ACR)
  --pull-policy <value>  always (default), or never for local build/load workflows
  --snapshot-schedule <cron>       Snapshot schedule (default: daily at 01:00, shop timezone)
  --delta-schedule <cron>          Delta invocation schedule (default: every 20 minutes, at :05/:25/:45)
  --schedule <cron>                Compatibility alias for --snapshot-schedule
  --registry-username <name>       Optional username for a private registry
  --registry-password-file <path> Read its password from a private file
  --version             Show Git revision and build/commit dates
  --help                Show this help

The run command defaults to --mode snapshot, using installed configuration with no
prompts or package installation. Delta invocations check Skody and skip while deltaEnabled is false.
The default directory is /opt/skody-adapter.

With --apply, setup verifies the image and runs its health check for configuration, storage, ERP access, and Skody API access.
The default public image needs no registry credentials.
It preserves configuration and
run data, and stops with upgrade instructions if launcher templates are outdated.
It installs the cron schedule after setup checks succeed; it does not run a snapshot.
Existing timing is preserved unless explicitly changed. Both cron entries are enabled;
the server controls whether delta execution is allowed.
Mapping is bundled in the image.
Setup prints a file/status summary after inspection, success, or failure.
`;

// Keep --version as one JSON record for scripts. All other invocations show the embedded identity first.
if (!(process.argv.length === 3 && process.argv[2] === "--version")) {
  const identity = typeof BUILD_IDENTITY === "undefined" ? undefined : BUILD_IDENTITY;
  const version =
    identity && /^[a-f0-9]{40}$/.test(identity.revision)
      ? `sha-${identity.revision.slice(0, 12)}`
      : (identity?.revision ?? "development (unbundled source)");
  console.log(
    `${chalk.bold("Skody adapter setup")}  ${chalk.cyan(version)}${identity?.dirty ? chalk.yellow(" (local changes)") : ""}`
  );
  console.log(`Commit date: ${chalk.cyan(identity?.commitDate || "unavailable (source build)")}`);
}

try {
  if (process.argv[2] === "run") {
    const { values } = parseArgs({
      args: process.argv.slice(3),
      options: {
        directory: { type: "string" },
        mode: { type: "string" },
        help: { type: "boolean" },
      },
    });
    if (values.help)
      console.log(
        "Usage: adapter-skody-setup run [--mode snapshot|delta] [--directory /opt/skody-adapter]\nNever performs setup. Delta checks Skody's deltaEnabled flag; omitted mode runs a snapshot."
      );
    else {
      if (process.platform !== "linux") throw new Error("The adapter launcher requires Linux.");
      process.umask(0o077);
      process.exitCode = await runAdapter({ directory: values.directory, mode: values.mode });
    }
  } else {
    const { values } = parseArgs({
      options: {
        config: { type: "string" },
        "api-key-file": { type: "string" },
        "skody-url": { type: "string" },
        image: { type: "string" },
        "pull-policy": { type: "string" },
        schedule: { type: "string" },
        "snapshot-schedule": { type: "string" },
        "delta-schedule": { type: "string" },
        "registry-username": { type: "string" },
        "registry-password-file": { type: "string" },
        apply: { type: "boolean", default: false },
        help: { type: "boolean" },
        version: { type: "boolean" },
      },
    });
    if (values.help) console.log(help);
    else if (values.version)
      console.log(
        typeof BUILD_IDENTITY === "undefined" ? "development (unbundled source)" : JSON.stringify(BUILD_IDENTITY)
      );
    else {
      process.umask(0o077);
      await checkPlatform();
      if (typeof BUILD_STANDALONE === "undefined" || !BUILD_STANDALONE)
        throw new Error(
          "Run the standalone setup executable so it can install its embedded runtime. Build it with npm run build:exe."
        );
      await setup(
        {
          config: values.config,
          apiKeyFile: values["api-key-file"],
          skodyUrl: values["skody-url"],
          image: values.image,
          pullPolicy: values["pull-policy"],
          schedule: values.schedule,
          snapshotSchedule: values["snapshot-schedule"],
          deltaSchedule: values["delta-schedule"],
          registryUsername: values["registry-username"],
          registryPasswordFile: values["registry-password-file"],
          apply: values.apply === true,
        },
        {
          executable: process.execPath,
          run,
          ask: prompt,
          templates: await loadTemplates(),
          log: console.log,
        }
      );
    }
  }
} catch (error) {
  console.error(
    chalk.red(
      `${process.argv[2] === "run" ? "Launcher" : "Setup"} failed: ${error instanceof Error ? error.message : "Unexpected error."}`
    )
  );
  process.exitCode =
    process.argv[2] === "run" && String((error as NodeJS.ErrnoException).code).startsWith("ERR_PARSE_ARGS") ? 2 : 1;
}
