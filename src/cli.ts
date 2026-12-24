import { parseArgs } from "node:util";
import { checkPlatform, run } from "./host.ts";
import { prompt } from "./prompt.ts";
import { setup } from "./setup.ts";
import { loadTemplates } from "./templates.ts";

declare const BUILD_IDENTITY: { revision: string; builtAt: string; commitDate: string } | undefined;

const help = `Skody adapter setup — Ubuntu Server 24.04 LTS

Usage: sudo ./adapter-skody-setup [options]

Prompts for SQL settings and a hidden API key. Reuses existing configuration.
Installs missing Docker/Compose and launcher packages, enables Docker/cron at
boot, and prepares /opt/skody-adapter. Confirms changes before applying them.

  --config <path>        Import an existing adapter.config.json instead of prompting
  --api-key-file <path>  Read the integration key from a file instead of prompting
  --skody-url <origin>   Skody HTTPS tenant origin
  --image <reference>    Locally installed image (default: skody-canonical-runner:local)
  --yes                 Apply without prompts; supply required files and tenant URL
  --version             Show Git revision and build/commit dates
  --help                Show this help

Setup preserves existing files and run data. It does not pull an image, run a
snapshot, or enable a schedule. Mapping is already bundled inside the image.
`;

try {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      "api-key-file": { type: "string" },
      "skody-url": { type: "string" },
      image: { type: "string" },
      yes: { type: "boolean", default: false },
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
    await setup(
      {
        config: values.config,
        apiKeyFile: values["api-key-file"],
        skodyUrl: values["skody-url"],
        image: values.image,
        yes: values.yes,
      },
      {
        run,
        ask: prompt,
        templates: await loadTemplates(),
        log: console.log,
      }
    );
  }
} catch (error) {
  console.error(`Setup failed: ${error instanceof Error ? error.message : "Unexpected error."}`);
  process.exitCode = 1;
}
