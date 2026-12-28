import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { chalk } from "zx";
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
  installFile,
  installExecutable,
  preflightDirectory,
  prepareDirectories,
  readExisting,
  type FileOwner,
} from "./files.ts";
import { asServiceUser, prepareAccount } from "./account.ts";
import { checked, inspectHost, installPackages } from "./host.ts";
import type { Run } from "./host.ts";
import { promptConfig } from "./prompt.ts";
import type { Prompt } from "./prompt.ts";
import { renderTemplates, type Templates } from "./templates.ts";
import { instanceSettings } from "./instances.ts";
import {
  hasRegistryCredential,
  loginRegistry,
  logoutRegistry,
  registryCredential,
  type RegistryCredential,
} from "./registry.ts";
import { inspectSetup } from "./inspection.ts";
import { inspectCron, installCron } from "./cron.ts";
import { printSetupSummary, type SetupStatus } from "./summary.ts";
import { checkInstalledRunner, inspectionHealthPrerequisite } from "./health.ts";
import { checkConnectivity, probeEndpoint, readAptEndpoints, urlEndpoint, type Endpoint } from "./connectivity.ts";

export interface Options {
  instance: string;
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
  force?: boolean;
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
  probe?: typeof probeEndpoint;
  aptEndpoints?: typeof readAptEndpoints;
}

export async function setup(options: Options, dependencies: Dependencies): Promise<void> {
  const instance = instanceSettings(options.instance);
  dependencies = {
    ...dependencies,
    directory: dependencies.directory ?? instance.directory,
    cronPath: dependencies.cronPath ?? instance.cronPath,
    templates: renderTemplates(dependencies.templates, instance.name),
  };
  const status: SetupStatus = { outcome: "failed", health: "not run", pendingChanges: 0, privateRegistry: false };
  try {
    await configureSetup(options, dependencies, status);
    status.outcome = options.apply ? "complete" : "inspection";
  } finally {
    await printSetupSummary({
      instance: instance.name,
      directory: dependencies.directory!,
      cronPath: dependencies.cronPath!,
      templates: dependencies.templates,
      status,
      log: dependencies.log,
    });
  }
}

async function configureSetup(options: Options, dependencies: Dependencies, status: SetupStatus): Promise<void> {
  const { run, templates, log, ask } = dependencies;
  const { name, serviceUser, projectName } = instanceSettings(options.instance);
  const directory = dependencies.directory!;
  const phase = (step: number, title: string) => {
    status.phase = title;
    log(`\n${chalk.bold.blue(`[${step}/${options.apply ? 9 : 5}] ${title}`)}`);
  };
  log(`Mode: ${options.apply ? chalk.yellow("APPLY") : chalk.cyan("INSPECTION")}`);
  log(`Instance: ${chalk.cyan(name)}`);
  log(`Deployment: ${chalk.cyan(directory)}`);
  phase(1, "Check download connectivity");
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
  const policy = pullPolicy(options.pullPolicy ?? env?.RUNNER_PULL_POLICY ?? "always");
  const suggestedImage = policy === "never" ? "skody-canonical-runner:local" : defaultImage;
  const image = imageName(options.image ?? env?.ADAPTER_IMAGE ?? suggestedImage);
  const plan = await inspectHost(run);
  const preflight = async (endpoints: Endpoint[]) => {
    const ok = await checkConnectivity(endpoints, log, dependencies.probe);
    if (endpoints.length) status.connectivity = ok && status.connectivity !== "failed" ? "passed" : "failed";
    if (!ok) {
      if (!options.force)
        throw new Error(
          "Connectivity check failed; no setup changes applied. Fix the reported endpoints and retry, or use --force to continue despite connectivity failures."
        );
      status.connectivityForced = true;
      log(chalk.yellow("Continuing despite connectivity failures because --force was supplied."));
    }
  };
  // Always verify distribution access, even when this run uses cached/local images and installed packages.
  const downloads: Endpoint[] = [
    urlEndpoint("Runner registry", `https://${registryHost(defaultImage)}`),
    urlEndpoint("GitHub releases", "https://github.com"),
    urlEndpoint("GitHub release assets", "https://release-assets.githubusercontent.com"),
  ];
  if (policy === "always") downloads.push(urlEndpoint("Runner registry", `https://${registryHost(image)}`));
  if (plan.packages.length) {
    downloads.push(...(await (dependencies.aptEndpoints ?? readAptEndpoints)(undefined, plan.dockerRepository)));
  }
  await preflight(downloads);

  phase(2, "Read and validate configuration");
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
  log(`Runner image: ${chalk.cyan(image)}`);
  log(`Pull policy: ${chalk.cyan(policy)}`);
  if (origin) log(`Skody tenant: ${chalk.cyan(origin)}`);

  phase(3, "Check tenant and ERP connectivity");
  const endpoints: Endpoint[] = [];
  if (origin) endpoints.push(urlEndpoint("Skody API", origin));
  else log(chalk.yellow("Skody API connectivity not checked: tenant URL is not configured yet."));
  if (config)
    endpoints.push({ label: "ERP", host: config.ERP_CONNECTION.server, port: config.ERP_CONNECTION.port, tls: false });
  else log(chalk.yellow("ERP connectivity not checked: adapter configuration is not available yet."));
  await preflight(endpoints);

  let host: string | undefined;
  let credential: RegistryCredential | undefined;
  let registryCredentialsNeeded = false;
  let anonymousRegistry = false;
  if (policy === "always") {
    host = registryHost(image);
    log(`Image registry: ${chalk.cyan(host)}`);
    anonymousRegistry =
      host === registryHost(defaultImage) && !options.registryUsername && !options.registryPasswordFile;
    status.privateRegistry = !anonymousRegistry;
    registryCredentialsNeeded =
      !anonymousRegistry &&
      Boolean(
        options.registryUsername || options.registryPasswordFile || !(await hasRegistryCredential(directory, host))
      );
    if (anonymousRegistry)
      log(`The public runner registry supports ${chalk.cyan("anonymous pulls")}; no registry credentials are needed.`);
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

  phase(4, "Inspect host and plan changes");
  log(`Host architecture: ${chalk.cyan(plan.architecture)}`);
  if (policy === "always" && plan.architecture !== "amd64")
    throw new Error("The published runner image currently supports x64 (amd64) hosts only.");
  const currentTimezone = await checked(run, ["timedatectl", "show", "--property=Timezone", "--value"]);
  const timezone = config ? timezoneName(config.IANA_TIMEZONE) : undefined;
  const rootOwner = dependencies.rootOwner ?? { uid: 0, gid: 0 };
  const cron = await inspectCron({
    path: dependencies.cronPath!,
    directory,
    instance: name,
    serviceUser,
    timezone,
    owner: rootOwner,
    schedule: options.schedule,
    snapshotSchedule: options.snapshotSchedule,
    deltaSchedule: options.deltaSchedule,
  });
  const changes = await inspectSetup({
    directory,
    executable: dependencies.executable,
    serviceUser,
    rootOwner,
    run,
    packages: plan,
    env,
    registry: anonymousRegistry ? undefined : host,
    registryCredentialsNeeded,
  });
  changes.push(...cron.changes);
  status.pendingChanges = changes.length;
  log(
    `VM timezone: ${chalk.cyan(currentTimezone || "unset (UTC)")}. Facility timezone: ${chalk.cyan(timezone ?? "needs adapter configuration")}.`
  );
  const scheduleTimezone = timezone ?? "facility timezone pending";
  log(
    `Snapshot window: ${chalk.cyan(cron.snapshotSchedule)} (${chalk.cyan(scheduleTimezone)}), running as ${chalk.cyan(serviceUser)}.`
  );
  log(
    `Refresh snapshots at least ${chalk.cyan("24 hours")} old within this window; create a missing active snapshot at any hour.`
  );
  log(
    `Delta schedule: ${chalk.cyan(cron.deltaSchedule)} (${chalk.cyan(scheduleTimezone)}); each invocation checks Skody's deltaEnabled flag.`
  );
  if (changes.length) {
    log(chalk.bold.yellow("Pending setup changes:"));
    for (const change of changes) log(`${chalk.yellow("-")} ${change}`);
  } else log(chalk.green("No local setup changes needed."));
  if (!options.apply) {
    if (!config)
      log(
        `Adapter configuration is needed on ${chalk.cyan("--apply")}: supply ${chalk.cyan("--config")} or use the interactive prompts.`
      );
    if (!key)
      log(
        `Skody API key is needed on ${chalk.cyan("--apply")}: supply ${chalk.cyan("--api-key-file")} or use the hidden prompt.`
      );
    if (!origin)
      log(
        `Tenant URL is needed on ${chalk.cyan("--apply")}: supply ${chalk.cyan("--skody-url")} or use the interactive prompt.`
      );
    if (host)
      log(
        `Image pull${anonymousRegistry ? "" : " and registry authentication"} is checked only on ${chalk.cyan("--apply")} (${chalk.cyan(image)}).`
      );
    log(
      `On ${chalk.cyan("--apply")}, setup installs and enables schedules, then checks configuration, storage, ERP access, and Skody API access. A failed final health check is a warning.`
    );
    log(`Inspection only; no setup changes applied. Rerun with ${chalk.cyan("--apply")} to apply changes.`);
    phase(5, "Check installed runner health");
    const health = { directory, serviceUser, projectName, run, log, status };
    const reason = await inspectionHealthPrerequisite(health, env);
    if (reason) {
      status.health = "skipped";
      status.healthReason = reason;
      log(chalk.yellow(`Runner health check skipped: ${reason}`));
    } else await checkInstalledRunner(health);
    return;
  }

  if (!config || !key || !origin) throw new Error("Configuration, API key and tenant URL are required to apply setup.");
  phase(5, "Install required packages");
  log(
    plan.packages.length
      ? `Packages: ${plan.packages.map((name) => chalk.cyan(name)).join(", ")}`
      : chalk.green("Required packages are already installed.")
  );
  await (dependencies.install ?? installPackages)(run, plan);
  phase(6, "Prepare service account and deployment files");
  const account = await prepareAccount(run, directory, serviceUser);
  log(`Service account: ${chalk.cyan(serviceUser)} (UID ${chalk.cyan(account.uid)}, GID ${chalk.cyan(account.gid)})`);
  const serviceRun = asServiceUser(run, serviceUser);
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
  await installFile(
    join(directory, "config/adapter.config.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    0o600,
    account
  );
  await installFile(join(directory, "secrets/skody-api-key"), `${key}\n`, 0o600, account);

  phase(7, "Verify Docker and the runner image");
  await checked(run, ["systemctl", "enable", "--now", "docker.service"], { inherit: true });
  const dockerOptions = {
    cwd: directory,
    env: { DOCKER_CONFIG: join(directory, ".docker"), COMPOSE_PROJECT_NAME: projectName },
  };
  await checked(serviceRun, ["docker", "--host", "unix:///var/run/docker.sock", "info"], dockerOptions);
  await checked(serviceRun, ["docker", "compose", "version"], dockerOptions);
  if (host) {
    if (anonymousRegistry) await logoutRegistry(serviceRun, directory, host, account);
    else await loginRegistry(serviceRun, directory, host, credential, account);
  }
  await checked(
    serviceRun,
    [
      "docker",
      "compose",
      "--project-name",
      projectName,
      "--env-file",
      ".env",
      "--file",
      "compose.yaml",
      "config",
      "--quiet",
    ],
    dockerOptions
  );

  if (policy === "always") {
    log(`Pulling image: ${chalk.cyan(image)} (timeout ${chalk.cyan("300s")})`);
    await checked(
      serviceRun,
      [
        "timeout",
        "--kill-after=30s",
        "300s",
        "docker",
        "compose",
        "--project-name",
        projectName,
        "--env-file",
        ".env",
        "--file",
        "compose.yaml",
        "pull",
        "--policy",
        "always",
        "adapter",
      ],
      { ...dockerOptions, inherit: true }
    );
  } else {
    log(`Checking local image: ${chalk.cyan(image)}`);
    const installed = await serviceRun(["docker", "image", "inspect", image], dockerOptions);
    if (installed.code !== 0)
      throw new Error(`The image ${image} is not present locally. Build or load it, then rerun setup --apply.`);
  }
  phase(8, "Enable instance schedules");
  await installCron(cron, rootOwner);
  await checked(run, ["systemctl", "enable", "--now", "cron.service"], { inherit: true });
  log(chalk.green("Setup complete. Configuration and credentials are stored in private files."));
  log(`Run a snapshot explicitly: ${chalk.cyan(`sudo -u ${serviceUser} ${directory}/run.sh`)}`);
  log(
    `Schedules enabled in ${chalk.cyan(cron.path)}: snapshot ${chalk.cyan(cron.snapshotSchedule)}; delta ${chalk.cyan(cron.deltaSchedule)} (${chalk.cyan(timezone)}).`
  );

  // External availability must not leave a complete local installation unfinished.
  phase(9, "Check runner health");
  await checkInstalledRunner({ directory, serviceUser, projectName, run, log, status });
}
