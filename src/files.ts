import { constants } from "node:fs";
import { lstat, mkdir, open, chmod, chown } from "node:fs/promises";
import { join } from "node:path";

export const deploymentDirectory = "/opt/skody-adapter";

async function inspect(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Reject links before touching root-owned deployment files or container-writable directories. */
export async function preflightDirectory(directory: string): Promise<void> {
  for (const name of ["", "config", "secrets", "data", ".docker"]) {
    const info = await inspect(join(directory, name));
    if (info && !info.isDirectory()) throw new Error(`Expected a real directory: ${join(directory, name)}`);
  }
  for (const name of [
    ".env",
    "config/adapter.config.json",
    "secrets/skody-api-key",
    "compose.yaml",
    "run.sh",
    "cron.example",
  ]) {
    const info = await inspect(join(directory, name));
    if (info && (!info.isFile() || info.nlink !== 1))
      throw new Error(`Expected a regular file without links: ${join(directory, name)}`);
  }
}

export async function readExisting(path: string): Promise<string | undefined> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Expected a regular file without links: ${path}`);
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export async function prepareDirectories(directory: string, containerUid = 1000, rootUid = 0): Promise<void> {
  for (const [name, mode, owner] of [
    ["", 0o755, rootUid],
    [".docker", 0o700, rootUid],
    ["config", 0o700, containerUid],
    ["secrets", 0o700, containerUid],
    ["data", 0o700, containerUid],
  ] as const) {
    const path = join(directory, name);
    await mkdir(path, { mode, recursive: true });
    await chmod(path, mode);
    await chown(path, owner, owner);
  }
}

/** Create missing files only. Existing contents survive reruns; permissions are repaired. */
export async function installFile(path: string, contents: string, mode: number, owner: number): Promise<boolean> {
  let created = true;
  let file;
  try {
    file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    created = false;
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Expected a regular file without links: ${path}`);
    await file.chmod(mode);
    await file.chown(owner, owner);
    if (created) await file.writeFile(contents, "utf8");
  } finally {
    await file.close();
  }
  return created;
}
