import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { apiKey, imageName, parseConfig, readEnv, tenantOrigin, validateConfig } from "./config.ts";
import { deploymentDirectory, installFile, preflightDirectory, prepareDirectories, readExisting } from "./files.ts";
import { checked, inspectHost, installPackages } from "./host.ts";
import type { Run } from "./host.ts";
import { promptConfig } from "./prompt.ts";
import type { Prompt } from "./prompt.ts";
import type { Templates } from "./templates.ts";

export interface Options {
  config?: string;
  apiKeyFile?: string;
  skodyUrl?: string;
  image?: string;
  yes: boolean;
}

interface Dependencies {
  run: Run;
  ask: Prompt;
  templates: Templates;
  log(message: string): void;
  // Tests provide isolated directories and a fake package installer, never host mutations.
  directory?: string;
  containerUid?: number;
  rootUid?: number;
  install?: typeof installPackages;
}

export async function setup(options: Options, dependencies: Dependencies): Promise<void> {
  const { run, templates, log } = dependencies;
  const directory = dependencies.directory ?? deploymentDirectory;
  await preflightDirectory(directory);
  const existingConfig = await readExisting(join(directory, "config/adapter.config.json"));
  const existingKey = await readExisting(join(directory, "secrets/skody-api-key"));
  const existingEnv = await readExisting(join(directory, ".env"));
  const env = existingEnv === undefined ? undefined : readEnv(existingEnv);
  const ask: Prompt = (label, fallback, secret) => {
    if (options.yes)
      throw new Error(
        `Missing ${label}. Unattended setup requires --config, --api-key-file and --skody-url for a new deployment.`
      );
    return dependencies.ask(label, fallback, secret);
  };

  // Validate all supplied data before installing packages or writing deployment files.
  let config;
  if (options.config) config = parseConfig(await readFile(options.config, "utf8"));
  else if (existingConfig !== undefined) config = parseConfig(existingConfig);
  else config = validateConfig(await promptConfig(ask));
  if (existingConfig !== undefined && !isDeepStrictEqual(parseConfig(existingConfig), config)) {
    throw new Error(
      "A different adapter.config.json is already installed. Edit that file explicitly; setup preserves existing configuration."
    );
  }
  const key = apiKey(
    options.apiKeyFile
      ? await readFile(options.apiKeyFile, "utf8")
      : (existingKey ?? (await ask("Skody integration API key (hidden)", undefined, true)))
  );
  if (existingKey !== undefined && apiKey(existingKey) !== key)
    throw new Error("A different API key is already installed. Update secrets/skody-api-key explicitly.");
  const origin = tenantOrigin(options.skodyUrl ?? env?.SKODY_URL ?? (await ask("Skody HTTPS tenant origin")));
  const image = imageName(
    options.image ??
      env?.ADAPTER_IMAGE ??
      (options.yes
        ? "skody-canonical-runner:local"
        : await ask("Installed adapter image", "skody-canonical-runner:local"))
  );
  if (env && (tenantOrigin(env.SKODY_URL) !== origin || env.ADAPTER_IMAGE !== image)) {
    throw new Error(
      "Different settings are already installed in .env. Edit that file explicitly; setup preserves existing configuration."
    );
  }

  const plan = await inspectHost(run);
  log(`Deployment: ${directory}`);
  log(
    plan.packages.length
      ? `Install missing packages: ${plan.packages.join(", ")}`
      : "Docker, Compose, and launcher packages are installed."
  );
  log("Enable Docker and cron at boot; create missing files and repair their permissions.");
  log("Existing configuration, secrets, and run data will be preserved. No snapshot or cron schedule will be started.");
  if (!options.yes && !/^y(es)?$/i.test(await ask("Continue", "no"))) {
    log("Setup cancelled; no changes made.");
    return;
  }

  await (dependencies.install ?? installPackages)(run, plan);
  const rootUid = dependencies.rootUid ?? 0;
  const containerUid = dependencies.containerUid ?? 1000;
  await preflightDirectory(directory);
  await prepareDirectories(directory, containerUid, rootUid);
  for (const name of ["compose.yaml", "run.sh", "cron.example"] as const) {
    await installFile(join(directory, name), templates[name], name === "run.sh" ? 0o755 : 0o644, rootUid);
  }
  await installFile(
    join(directory, ".env"),
    `${templates[".env.example"].trimEnd()}\nADAPTER_IMAGE=${image}\nSKODY_URL=${origin}\n`,
    0o600,
    rootUid
  );
  await installFile(
    join(directory, "config/adapter.config.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    0o600,
    containerUid
  );
  await installFile(join(directory, "secrets/skody-api-key"), `${key}\n`, 0o600, containerUid);

  await checked(run, ["systemctl", "enable", "--now", "docker.service", "cron.service"], { inherit: true });
  const dockerOptions = { cwd: directory, env: { DOCKER_CONFIG: join(directory, ".docker") } };
  await checked(run, ["docker", "--host", "unix:///var/run/docker.sock", "info"], dockerOptions);
  await checked(run, ["docker", "compose", "version"], dockerOptions);
  await checked(
    run,
    ["docker", "compose", "--env-file", ".env", "--file", "compose.yaml", "config", "--quiet"],
    dockerOptions
  );

  log("Setup complete. Configuration and the API key are stored in private files.");
  const installed = await run(["docker", "image", "inspect", image], dockerOptions);
  if (installed.code !== 0)
    log(
      `The image ${image} is not present locally. Build or load the supplied image before the first run; image pulling is disabled.`
    );
  log(`Run a snapshot explicitly: sudo ${directory}/run.sh`);
  log(
    `After verifying a snapshot, choose a schedule in ${directory}/cron.example and install it in /etc/cron.d/skody-adapter.`
  );
}
