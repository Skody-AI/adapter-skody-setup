import { join } from "node:path";
import { readExisting, installFile, type FileOwner } from "./files.ts";
import { checked, type Run } from "./host.ts";

export interface RegistryCredential {
  username: string;
  password: string;
}

export function registryCredential(username: string, input: string): RegistryCredential {
  const password = input.replace(/\r?\n$/, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(username)) throw new Error("Registry username must be a token name.");
  if (!password || /[\x00-\x1f\x7f]/.test(password))
    throw new Error("Registry password must contain one nonempty line.");
  return { username, password };
}

/** Let Docker use saved credentials or an installed credential helper without decoding secrets. */
export async function hasRegistryCredential(directory: string, host: string): Promise<boolean> {
  const contents = await readExisting(join(directory, ".docker/config.json"));
  if (contents === undefined) return false;
  try {
    const config = JSON.parse(contents);
    return Boolean(config.auths?.[host] || config.credHelpers?.[host] || config.credsStore);
  } catch {
    throw new Error("Existing .docker/config.json must contain valid Docker configuration.");
  }
}

export async function loginRegistry(
  run: Run,
  directory: string,
  host: string,
  credential: RegistryCredential | undefined,
  owner: FileOwner
): Promise<void> {
  const path = join(directory, ".docker/config.json");
  const previous = await readExisting(path);
  if (previous !== undefined) await installFile(path, previous, 0o600, owner);
  if (!credential) return;

  await checked(run, ["docker", "login", host, "--username", credential.username, "--password-stdin"], {
    cwd: directory,
    env: { DOCKER_CONFIG: join(directory, ".docker") },
    input: `${credential.password}\n`,
  });
  // Docker owns the file contents; verify and tighten its permissions after login too.
  const saved = await readExisting(path);
  if (saved === undefined) throw new Error("Docker login did not create its credential configuration.");
  await installFile(path, saved, 0o600, owner);
}
