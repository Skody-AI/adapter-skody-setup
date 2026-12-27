import { checked, type Run } from "./host.ts";
import type { FileOwner } from "./files.ts";

/** Read the allocated identity without creating the account or changing its groups. */
export async function inspectAccount(run: Run, serviceUser: string): Promise<FileOwner | undefined> {
  const existing = await run(["getent", "passwd", serviceUser]);
  if (existing.code === 2) return undefined;
  if (existing.code !== 0) throw new Error(`Cannot look up the ${serviceUser} account (exit ${existing.code}).`);
  const uid = Number(await checked(run, ["id", "--user", serviceUser]));
  const gid = Number(await checked(run, ["id", "--group", serviceUser]));
  if (![uid, gid].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error(`${serviceUser} must have a non-root UID and primary GID.`);
  }
  return { uid, gid };
}

/** Provision once; cron and the container share this account's numeric identity. */
export async function prepareAccount(run: Run, directory: string, serviceUser: string): Promise<FileOwner> {
  let account = await inspectAccount(run, serviceUser);
  if (!account) {
    await checked(run, [
      "useradd",
      "--system",
      "--user-group",
      "--no-create-home",
      "--home-dir",
      directory,
      "--shell",
      "/usr/sbin/nologin",
      serviceUser,
    ]);
    account = await inspectAccount(run, serviceUser);
    if (!account) throw new Error(`The ${serviceUser} account was not created.`);
  }
  await checked(run, ["groupadd", "--force", "docker"]);
  await checked(run, ["usermod", "--append", "--groups", "docker", serviceUser]);
  return account;
}

/** Check Docker and registry access as the same account that cron will use. */
export function asServiceUser(run: Run, serviceUser: string): Run {
  return (args, options) => run(["runuser", "--user", serviceUser, "--", ...args], options);
}
