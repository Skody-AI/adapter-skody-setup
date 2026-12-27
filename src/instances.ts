import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { chalk } from "zx";
import type { Prompt } from "./prompt.ts";

export const instancesDirectory = "/opt/skody-adapter/instances";

export function instanceName(value: string): string {
  // Keep the prefixed Linux account name within 32 characters; also safe in paths and cron commands.
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,17}$/.test(value))
    throw new Error("Instance name must be 1–18 lowercase letters, digits or hyphens, starting with a letter.");
  return value;
}

export function instanceSettings(name: string) {
  name = instanceName(name);
  const identity = `skody-adapter-${name}`;
  return {
    name,
    directory: join(instancesDirectory, name),
    serviceUser: identity,
    projectName: identity,
    cronPath: `/etc/cron.d/${identity}`,
  };
}

/** Selection is read-only, including when inspecting a new instance. */
export async function selectInstance(
  supplied: string | undefined,
  options: { ask: Prompt; log(message: string): void; interactive: boolean; root?: string }
): Promise<string> {
  if (supplied !== undefined) return instanceName(supplied);
  if (!options.interactive) throw new Error("Supply --instance <name> for unattended setup.");
  const entries = await readdir(options.root ?? instancesDirectory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    }
  );
  const names = entries
    .filter((entry) => entry.isDirectory() && /^[a-z][a-z0-9-]{0,17}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (names.length) {
    options.log(chalk.bold("Select an instance:"));
    for (const [index, name] of names.entries()) options.log(`  ${index + 1}. ${chalk.cyan(name)}`);
    options.log(`  ${names.length + 1}. Add new instance`);
    for (;;) {
      const answer = (await options.ask("Instance number or name")).trim();
      if (names.includes(answer)) return answer;
      if (/^\d+$/.test(answer)) {
        const index = Number(answer) - 1;
        if (names[index]) return names[index];
        if (index === names.length) break;
      }
      options.log(chalk.yellow("Select an existing instance or Add new instance."));
    }
  }
  for (;;) {
    const answer = (await options.ask("New instance name (e.g. tenant-a)")).trim();
    try {
      instanceName(answer);
      if (entries.some((entry) => entry.name === answer)) throw new Error("That instance name already exists.");
      return answer;
    } catch (error) {
      options.log(chalk.yellow((error as Error).message));
    }
  }
}
