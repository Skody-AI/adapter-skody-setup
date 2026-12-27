import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  apiKey,
  defaultImage,
  imageName,
  parseConfig,
  pullPolicy,
  readEnv,
  registryHost,
  tenantOrigin,
  timezoneName,
  validateConfig,
} from "./config.ts";
import {
  deploymentDirectory,
  installFile,
  installExecutable,
  preflightDirectory,
  prepareDirectories,
  readExisting,
  type FileOwner,
} from "./files.ts";
import { asServiceUser, prepareAccount, serviceUser } from "./account.ts";
import { checked, inspectHost, installPackages } from "./host.ts";
import type { Run } from "./host.ts";
import { promptConfig } from "./prompt.ts";
import type { Prompt } from "./prompt.ts";
import type { Templates } from "./templates.ts";
import {
  hasRegistryCredential,
  loginRegistry,
  logoutRegistry,
  registryCredential,
  type RegistryCredential,
} from "./registry.ts";
import { inspectSetup } from "./inspection.ts";
import { cronPath, inspectCron, installCron } from "./cron.ts";

export interface Options {
  config?: string;
  apiKeyFile?: string;
  skodyUrl?: string;
  image?: string;
  pullPolicy?: string;
  registryUsername?: string;
  registryPasswordFile?: string;
  schedule?: string;
  snapshotSchedule?: string;
  deltaSchedule?: string;
  apply: boolean;
}

interface Dependencies {
  executable: string;
  run: Run;
  ask: Prompt;
  templates: Templates;
  log(message: string): void;
  // Tests provide isolated directories and a fake package installer, never host mutations.
  directory?: string;
  rootOwner?: FileOwner;
  cronPath?: string;
  install?: typeof installPackages;
}

export async function setup(options: Options, dependencies: Dependencies): Promise<void> {
  const { run, templates, log, ask } = dependencies;
  const directory = dependencies.directory ?? deploymentDirectory;
  if (!(await stat(dependencies.executable)).isFile()) throw new Error("Setup requires a standalone executable.");
  await preflightDirectory(directory);
  // Old setup preserved templates verbatim. Never report success with an obsolete launcher.
  for (const name of ["run.sh", "compose.yaml"] as const) {
    const current = await readExisting(join(directory, name));
    if (current !== undefined && current !== templates[name]) {
      throw new Error(
        `${name} differs from this release. Pause the schedule, wait for the active run, back up and replace run.sh and compose.yaml from this release, then rerun setup. With --apply, setup repairs the cron user to ${serviceUser} and enables scheduling. See the upgrade instructions.`
      );
    }
  }
  const existingConfig = await readExisting(join(directory, "config/adapter.config.json"));
  const existingKey = await readExisting(join(directory, "secrets/skody-api-key"));
  const existingEnv = await readExisting(join(directory, ".env"));
  const env = existingEnv === undefined ? undefined : readEnv(existingEnv);

  // Validate all supplied data before installing packages or writing deployment files.
  let config;
  if (options.config) config = parseConfig(await readFile(options.config, "utf8"));
  else if (existingConfig !== undefined) config = parseConfig(existingConfig);
  else if (options.apply) config = validateConfig(await promptConfig(ask));
  if (existingConfig !== undefined && !isDeepStrictEqual(parseConfig(existingConfig), config)) {
    throw new Error(
      "A different adapter.config.json is already installed. Edit that file explicitly; setup preserves existing configuration."
    );
  }
  const keyInput = options.apiKeyFile
    ? await readFile(options.apiKeyFile, "utf8")
    : (existingKey ?? (options.apply ? await ask("Skody integration API key (hidden)", undefined, true) : undefined));
  const key = keyInput === undefined ? undefined : apiKey(keyInput);
  if (existingKey !== undefined && apiKey(existingKey) !== key)
    throw new Error("A different API key is already installed. Update secrets/skody-api-key explicitly.");
  const originInput =
    options.skodyUrl ??
    env?.SKODY_URL ??
    (options.apply ? await ask("Skody tenant base URL (with https://)") : undefined);
  const origin = originInput === undefined ? undefined : tenantOrigin(originInput);
  const policy = pullPolicy(options.pullPolicy ?? env?.RUNNER_PULL_POLICY ?? "always");
  const suggestedImage = policy === "never" ? "skody-canonical-runner:local" : defaultImage;
  const image = imageName(options.image ?? env?.ADAPTER_IMAGE ?? suggestedImage);
  if (
    env &&
    (tenantOrigin(env.SKODY_URL) !== origin ||
      env.ADAPTER_IMAGE !== image ||
      (env.RUNNER_PULL_POLICY ?? "always") !== policy)
  ) {
    throw new Error(
      "Different settings are already installed in .env. Edit that file explicitly; setup preserves existing configuration."
    );
  }

  let host: string | undefined;
  let credential: RegistryCredential | undefined;
  let registryCredentialsNeeded = false;
  let anonymousRegistry = false;
  if (policy === "always") {
    host = registryHost(image);
    log(`Image registry: ${host}`);
    anonymousRegistry =
      host === registryHost(defaultImage) && !options.registryUsername && !options.registryPasswordFile;
    registryCredentialsNeeded =
      !anonymousRegistry &&
      Boolean(
        options.registryUsername || options.registryPasswordFile || !(await hasRegistryCredential(directory, host))
      );
    if (anonymousRegistry)
      log("The public runner registry supports anonymous pulls; no registry credentials are needed.");
    if (registryCredentialsNeeded) {
      const username = options.registryUsername ?? (options.apply ? await ask("Registry username") : undefined);
      const password = options.registryPasswordFile
        ? await readFile(options.registryPasswordFile, "utf8")
        : options.apply
          ? await ask("Registry password (hidden)", undefined, true)
          : undefined;
      if (username !== undefined && password !== undefined) credential = registryCredential(username, password);
    }
  } else if (options.registryUsername || options.registryPasswordFile) {
    throw new Error("Registry credentials are not used with --pull-policy never.");
  }

  const plan = await inspectHost(run);
  if (policy === "always" && plan.architecture !== "amd64")
    throw new Error("The published runner image currently supports x64 (amd64) hosts only.");
  const currentTimezone = await checked(run, ["timedatectl", "show", "--property=Timezone", "--value"]);
  const timezone = config ? timezoneName(config.IANA_TIMEZONE) : undefined;
  const changeTimezone = timezone !== undefined && timezone !== currentTimezone;
  const rootOwner = dependencies.rootOwner ?? { uid: 0, gid: 0 };
  const cron = await inspectCron({
    path: dependencies.cronPath ?? cronPath,
    directory,
    owner: rootOwner,
    schedule: options.schedule,
    snapshotSchedule: options.snapshotSchedule,
    deltaSchedule: options.deltaSchedule,
  });
  const changes = await inspectSetup({
    directory,
    executable: dependencies.executable,
    rootOwner,
    run,
    packages: plan,
    env,
    registry: anonymousRegistry ? undefined : host,
    registryCredentialsNeeded,
  });
  changes.push(...cron.changes);
  if (changeTimezone) changes.push(`Set VM timezone from ${currentTimezone || "unset (UTC)"} to ${timezone}.`);
  log(`Deployment: ${directory}`);
  log(`VM timezone: ${currentTimezone || "unset (UTC)"}. Shop timezone: ${timezone ?? "needs adapter configuration"}.`);
  const scheduleTimezone = timezone ?? "shop timezone pending";
  log(`Target snapshot schedule: ${cron.snapshotSchedule} (${scheduleTimezone}), running as ${serviceUser}.`);
  log(`Delta schedule: ${cron.deltaSchedule} (${scheduleTimezone}); each invocation checks Skody's deltaEnabled flag.`);
  if (changes.length) {
    log("Pending setup changes:");
    for (const change of changes) log(`- ${change}`);
  } else log("No local setup changes needed.");
  if (!options.apply) {
    if (!config) log("Adapter configuration is needed on --apply: supply --config or use the interactive prompts.");
    if (!key) log("Skody API key is needed on --apply: supply --api-key-file or use the hidden prompt.");
    if (!origin) log("Tenant URL is needed on --apply: supply --skody-url or use the interactive prompt.");
    if (host)
      log(
        `Image pull${anonymousRegistry ? "" : " and registry authentication"} is checked only on --apply (${image}).`
      );
    log("Inspection only; no changes made. Rerun with --apply to apply changes.");
    return;
  }

  if (!config || !key || !origin) throw new Error("Configuration, API key and tenant URL are required to apply setup.");
  await (dependencies.install ?? installPackages)(run, plan);
  const account = await prepareAccount(run, directory);
  const serviceRun = asServiceUser(run);
  await preflightDirectory(directory);
  await prepareDirectories(directory, account, rootOwner);
  // Migrate existing run artifacts once at setup, without following links outside data.
  await checked(run, [
    "chown",
    "--recursive",
    "--no-dereference",
    `${account.uid}:${account.gid}`,
    join(directory, "data"),
  ]);
  await installExecutable(dependencies.executable, directory, rootOwner);
  for (const name of ["compose.yaml", "run.sh", "cron.example"] as const) {
    await installFile(join(directory, name), templates[name], name === "run.sh" ? 0o755 : 0o644, rootOwner);
  }
  // Only these two fields are setup-managed; retain every customer setting and comment.
  const environment =
    existingEnv ??
    `${templates[".env.example"].trimEnd()}\nADAPTER_IMAGE=${image}\nSKODY_URL=${origin}\nRUNNER_PULL_POLICY=${policy}\n`;
  const settings = environment
    .split(/\r?\n/)
    .filter((line) => !/^RUNNER_(UID|GID)=/.test(line))
    .join("\n")
    .trimEnd();
  await installFile(
    join(directory, ".env"),
    `${settings}\nRUNNER_UID=${account.uid}\nRUNNER_GID=${account.gid}\n`,
    0o600,
    account,
    true
  );
  // The deployment root stays installer-owned; the launcher only needs this existing lock file.
  await installFile(join(directory, "run.lock"), "", 0o600, account);
  await installFile(
    join(directory, "config/adapter.config.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    0o600,
    account
  );
  await installFile(join(directory, "secrets/skody-api-key"), `${key}\n`, 0o600, account);

  await checked(run, ["systemctl", "enable", "--now", "docker.service"], { inherit: true });
  const dockerOptions = { cwd: directory, env: { DOCKER_CONFIG: join(directory, ".docker") } };
  await checked(serviceRun, ["docker", "--host", "unix:///var/run/docker.sock", "info"], dockerOptions);
  await checked(serviceRun, ["docker", "compose", "version"], dockerOptions);
  if (host) {
    if (anonymousRegistry) await logoutRegistry(serviceRun, directory, host, account);
    else await loginRegistry(serviceRun, directory, host, credential, account);
  }
  await checked(
    serviceRun,
    ["docker", "compose", "--env-file", ".env", "--file", "compose.yaml", "config", "--quiet"],
    dockerOptions
  );

  if (policy === "always") {
    // Share the launcher lock so setup cannot change its selected image between pull and run.
    await checked(
      serviceRun,
      [
        "flock",
        "--exclusive",
        "--nonblock",
        "run.lock",
        "timeout",
        "--kill-after=30s",
        "300s",
        "docker",
        "compose",
        "--env-file",
        ".env",
        "--file",
        "compose.yaml",
        "pull",
        "--policy",
        "always",
        "adapter",
      ],
      dockerOptions
    );
  } else {
    const installed = await serviceRun(["docker", "image", "inspect", image], dockerOptions);
    if (installed.code !== 0)
      log(
        `The image ${image} is not present locally. Build or load it before the first run; image pulling is disabled.`
      );
  }
  // Enable future runs only after configuration, service access and image checks succeed.
  if (changeTimezone) {
    await checked(run, ["timedatectl", "set-timezone", timezone]);
  }
  await installCron(cron, rootOwner);
  await checked(run, ["systemctl", "enable", "--now", "cron.service"], { inherit: true });
  log("Setup complete. Configuration and credentials are stored in private files.");
  log(`Run a snapshot explicitly: sudo -u ${serviceUser} ${directory}/run.sh`);
  log(
    `Schedules enabled in ${cron.path}: snapshot ${cron.snapshotSchedule}; delta ${cron.deltaSchedule} (${timezone}).`
  );
}
