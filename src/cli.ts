import { parseArgs } from "node:util";
import { checkPlatform, run } from "./host.ts";
import { prompt } from "./prompt.ts";
import { setup } from "./setup.ts";
import { loadTemplates } from "./templates.ts";
import { runSnapshot } from "./launcher.ts";

declare const BUILD_IDENTITY: { revision: string; builtAt: string; commitDate: string } | undefined;
// Defined only by the executable compiler; a source bundle must not install the host's runtime binary.
declare const BUILD_STANDALONE: boolean | undefined;

const help = `Skody adapter setup — Ubuntu Server 24.04 LTS

Usage: sudo ./adapter-skody-setup [options]
       sudo -u skody-adapter /opt/skody-adapter/adapter-skody-setup run [--directory <path>]

By default, inspect the installation and report pending changes without prompts
or changes. Rerun with --apply to install missing packages, enable Docker/cron at
boot, and create the service account and deployment files. Existing configuration
is reused; --apply prompts for missing settings and secrets.

  --apply               Apply setup changes; omitted means inspection only
  --config <path>        Import an existing adapter.config.json instead of prompting
  --api-key-file <path>  Read the integration key from a file instead of prompting
  --skody-url <origin>   Skody HTTPS tenant origin
  --image <reference>    Supplied ACR image (default: canonical/runner:stable in Skody ACR)
  --pull-policy <value>  always (default), or never for local build/load workflows
  --schedule <cron>      Cron schedule; new installations default to every 20 minutes
  --registry-username <name>       Installation's pull-only ACR token name
  --registry-password-file <path> Read its password from a private file
  --version             Show Git revision and build/commit dates
  --help                Show this help

The run command launches one snapshot using installed configuration, with no
prompts or package installation. The default directory is /opt/skody-adapter.

With --apply, setup logs into ACR and verifies an image pull. It preserves configuration and
run data, and stops with upgrade instructions if launcher templates are outdated.
It installs the cron schedule after setup checks succeed; it does not launch an immediate run.
Existing schedules are preserved unless --schedule is supplied. Mapping is bundled in the image.
`;

try {
  if (process.argv[2] === "run") {
    const { values } = parseArgs({
      args: process.argv.slice(3),
      options: {
        directory: { type: "string" },
        help: { type: "boolean" },
      },
    });
    if (values.help)
      console.log(
        "Usage: adapter-skody-setup run [--directory /opt/skody-adapter]\nRuns one snapshot; never performs setup."
      );
    else {
      if (process.platform !== "linux") throw new Error("The snapshot launcher requires Linux.");
      process.umask(0o077);
      process.exitCode = await runSnapshot({ directory: values.directory });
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
          registryUsername: values["registry-username"],
          registryPasswordFile: values["registry-password-file"],
          apply: values.apply,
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
    `${process.argv[2] === "run" ? "Launcher" : "Setup"} failed: ${error instanceof Error ? error.message : "Unexpected error."}`
  );
  process.exitCode =
    process.argv[2] === "run" && String((error as NodeJS.ErrnoException).code).startsWith("ERR_PARSE_ARGS") ? 2 : 1;
}
