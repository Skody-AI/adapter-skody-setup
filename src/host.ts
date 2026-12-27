import { $ } from "zx";
import { readFile, stat, writeFile, chmod } from "node:fs/promises";

export interface CommandResult {
  code: number;
  stdout: string;
}
export type Run = (
  args: string[],
  options?: { inherit?: boolean; cwd?: string; env?: NodeJS.ProcessEnv; input?: string }
) => Promise<CommandResult>;

/** Commands are argument arrays. No configuration or credentials are evaluated by a shell. */
export const run: Run = async (args, options = {}) => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
    LC_ALL: "C",
    DOCKER_HOST: "unix:///var/run/docker.sock",
  };
  // Always provision the local Linux daemon, independent of the caller's Docker context.
  for (const key of ["DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"]) delete env[key];
  // Compose must validate the installed .env, not overrides inherited by sudo.
  for (const key of [
    "COMPOSE_PROJECT_NAME",
    "COMPOSE_FILE",
    "COMPOSE_ENV_FILES",
    "ADAPTER_IMAGE",
    "SKODY_URL",
    "RUNNER_TIMEOUT_SECONDS",
    "RUNNER_RETENTION_DAYS",
    "RUNNER_EXECUTION_ID",
    "RUNNER_PULL_POLICY",
    "RUNNER_UID",
    "RUNNER_GID",
  ])
    delete env[key];
  const result = await $({
    quiet: true,
    nothrow: true,
    env,
    cwd: options.cwd,
    input: options.input,
    // Setup owns interactive input; timeout's background process group must not read the terminal.
    stdio: options.inherit ? ["ignore", "inherit", "inherit"] : undefined,
  })`${args}`;
  return { code: result.exitCode ?? 1, stdout: result.stdout };
};

export async function checked(runCommand: Run, args: string[], options?: Parameters<Run>[1]): Promise<string> {
  const result = await runCommand(args, options);
  if (result.code !== 0) throw new Error(`${args[0]} ${args.slice(1).join(" ")} failed (exit ${result.code}).`);
  return result.stdout.trim();
}

export function validatePlatform(platform: string, release: string): void {
  const fields = Object.fromEntries(
    release.split("\n").flatMap((line) => {
      const match = /^([A-Z_]+)="?([^"\n]*)"?$/.exec(line);
      return match ? [[match[1], match[2]]] : [];
    })
  );
  if (platform !== "linux" || fields.ID !== "ubuntu" || fields.VERSION_ID !== "24.04") {
    throw new Error("This installer supports Ubuntu Server 24.04 LTS with systemd.");
  }
}

export async function checkPlatform(): Promise<void> {
  validatePlatform(process.platform, await readFile("/etc/os-release", "utf8"));
  if (process.getuid?.() !== 0)
    throw new Error("Run setup with sudo to inspect private deployment files or apply installation changes.");
  try {
    await stat("/run/systemd/system");
  } catch {
    throw new Error("systemd must be running on this host.");
  }
}

export interface InstallPlan {
  packages: string[];
  dockerRepository: boolean;
  architecture: string;
}

const utilities = ["ca-certificates", "curl", "util-linux", "cron", "tzdata"];
const conflicts = [
  "docker.io",
  "docker-compose",
  "docker-compose-v2",
  "docker-doc",
  "docker-buildx",
  "podman-docker",
  "containerd",
  "runc",
];

async function installed(exec: Run, name: string): Promise<boolean> {
  const result = await exec(["dpkg-query", "--show", "--showformat=${db:Status-Status}", name]);
  return result.code === 0 && result.stdout.trim() === "installed";
}

/** Reuse an existing Engine/Compose pair; install from Docker's repository on a fresh VM. */
export async function inspectHost(exec: Run): Promise<InstallPlan> {
  const architecture = await checked(exec, ["dpkg", "--print-architecture"]);
  if (!["amd64", "arm64"].includes(architecture)) throw new Error("Only amd64 and arm64 hosts are supported.");
  const packages: string[] = [];
  for (const name of utilities) if (!(await installed(exec, name))) packages.push(name);
  const docker = (await exec(["docker", "--version"])).code === 0;
  const compose = docker && (await exec(["docker", "compose", "version"])).code === 0;
  if (docker && compose) return { packages, dockerRepository: false, architecture };

  // Ubuntu's own Docker package needs Ubuntu's Compose plugin; never mix providers.
  if (docker && (await installed(exec, "docker.io"))) {
    packages.push("docker-compose-v2");
    return { packages, dockerRepository: false, architecture };
  }
  if (docker && !(await installed(exec, "docker-ce-cli"))) {
    throw new Error(
      "Existing Docker is not managed by Ubuntu or Docker's APT packages. Install a matching Compose plugin, then rerun setup."
    );
  }
  const found: string[] = [];
  for (const name of conflicts) if (await installed(exec, name)) found.push(name);
  if (found.length)
    throw new Error(
      `Docker installation conflicts with: ${found.join(", ")}. Resolve the existing runtime before rerunning setup.`
    );
  for (const name of ["docker-ce", "docker-ce-cli", "containerd.io", "docker-buildx-plugin", "docker-compose-plugin"]) {
    if (!(await installed(exec, name))) packages.push(name);
  }
  return { packages, dockerRepository: true, architecture };
}

export interface RepositoryFiles {
  read(path: string): Promise<string | undefined>;
  write(path: string, contents: string): Promise<void>;
}

const repositoryFiles: RepositoryFiles = {
  async read(path) {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  },
  async write(path, contents) {
    await writeFile(path, contents, { mode: 0o644 });
    await chmod(path, 0o644);
  },
};

/** Follow Docker's documented APT install, without removing an existing runtime. */
export async function installPackages(exec: Run, plan: InstallPlan, files = repositoryFiles): Promise<void> {
  if (!plan.packages.length) return;
  const options = { inherit: true, env: { DEBIAN_FRONTEND: "noninteractive" } };
  const aptInstall = async (packages: string[]) => {
    if (packages.length)
      await checked(exec, ["apt-get", "install", "--yes", "--no-install-recommends", ...packages], options);
  };
  if (plan.dockerRepository) {
    // Respect an administrator's existing Docker repository instead of adding a duplicate.
    const configured =
      (await files.read("/etc/apt/sources.list.d/docker.sources")) ??
      (await files.read("/etc/apt/sources.list.d/docker.list"));
    if (!configured) {
      await checked(exec, ["apt-get", "update"], options);
      await aptInstall(plan.packages.filter((name) => ["ca-certificates", "curl"].includes(name)));
      await checked(exec, ["install", "-m", "0755", "-d", "/etc/apt/keyrings"], options);
      await checked(
        exec,
        [
          "curl",
          "--fail",
          "--silent",
          "--show-error",
          "--location",
          "--proto",
          "=https",
          "--proto-redir",
          "=https",
          "--connect-timeout",
          "15",
          "--max-time",
          "120",
          "https://download.docker.com/linux/ubuntu/gpg",
          "--output",
          "/etc/apt/keyrings/docker.asc",
        ],
        options
      );
      await checked(exec, ["chmod", "a+r", "/etc/apt/keyrings/docker.asc"], options);
      await files.write(
        "/etc/apt/sources.list.d/docker.sources",
        [
          "Types: deb",
          "URIs: https://download.docker.com/linux/ubuntu",
          "Suites: noble",
          "Components: stable",
          `Architectures: ${plan.architecture}`,
          "Signed-By: /etc/apt/keyrings/docker.asc",
          "",
        ].join("\n")
      );
    }
  }
  await checked(exec, ["apt-get", "update"], options);
  await aptInstall(plan.packages);
}
