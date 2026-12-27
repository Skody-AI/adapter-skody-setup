import { constants } from "node:fs";
import { lstat, mkdir, open, chmod, chown, copyFile, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export interface FileOwner {
  uid: number;
  gid: number;
}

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
  for (let parent = dirname(resolve(directory)); parent !== dirname(parent); parent = dirname(parent)) {
    const info = await inspect(parent);
    if (info && !info.isDirectory()) throw new Error(`Expected a real directory: ${parent}`);
  }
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
    "adapter-skody-setup",
    "cron.example",
    "schedule.json",
    ".docker/config.json",
  ]) {
    const info = await inspect(join(directory, name));
    if (info && (!info.isFile() || info.nlink !== 1))
      throw new Error(`Expected a regular file without links: ${join(directory, name)}`);
  }
}

/** Atomically install this executable; an active invocation keeps its original binary. */
export async function installExecutable(source: string, directory: string, owner: FileOwner): Promise<void> {
  const target = join(directory, "adapter-skody-setup");
  if (resolve(source) === resolve(target)) {
    await chmod(target, 0o755);
    await chown(target, owner.uid, owner.gid);
    return;
  }
  const temporary = await mkdtemp(join(directory, ".setup-"));
  try {
    const candidate = join(temporary, "adapter-skody-setup");
    await copyFile(source, candidate, constants.COPYFILE_EXCL);
    await chmod(candidate, 0o755);
    await chown(candidate, owner.uid, owner.gid);
    await rename(candidate, target);
  } finally {
    await rm(temporary, { recursive: true, force: true });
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

export async function prepareDirectories(directory: string, account: FileOwner, root: FileOwner): Promise<void> {
  // mkdir's recursive parents inherit setup's private umask. Shared parents must remain traversable.
  const parents: string[] = [];
  for (let parent = dirname(directory); !(await inspect(parent)); parent = dirname(parent)) parents.push(parent);
  for (const parent of parents.reverse()) {
    await mkdir(parent, { mode: 0o755, recursive: true });
    await chmod(parent, 0o755);
    await chown(parent, root.uid, root.gid);
  }
  for (const [name, mode, owner] of [
    ["", 0o755, root],
    [".docker", 0o700, account],
    ["config", 0o700, account],
    ["secrets", 0o700, account],
    ["data", 0o700, account],
  ] as const) {
    const path = join(directory, name);
    await mkdir(path, { mode, recursive: true });
    await chmod(path, mode);
    await chown(path, owner.uid, owner.gid);
  }
}

/** Preserve existing contents unless explicitly replacing setup-managed settings. */
export async function installFile(
  path: string,
  contents: string,
  mode: number,
  owner: FileOwner,
  replaceExisting = false
): Promise<boolean> {
  let created = true;
  let file;
  try {
    file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    created = false;
    file = await open(path, (replaceExisting ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW);
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Expected a regular file without links: ${path}`);
    await file.chmod(mode);
    await file.chown(owner.uid, owner.gid);
    if (created || replaceExisting) {
      await file.truncate(0);
      await file.writeFile(contents, "utf8");
    }
  } finally {
    await file.close();
  }
  return created;
}
