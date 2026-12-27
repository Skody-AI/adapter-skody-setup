import { readFile } from "node:fs/promises";
import { instanceSettings } from "./instances.ts";

// Setup owns all host deployment templates and embeds them in its executable.
export const templateNames = [
  "compose.yaml",
  "cron.example",
  "adapter.config.example.json",
  ".env.example",
  "run.sh",
] as const;
export type Templates = Record<(typeof templateNames)[number], string>;
declare const BUNDLED_TEMPLATES: Templates | undefined;

/** The build embeds templates so a downloaded executable works without a checkout. */
export async function loadTemplates(): Promise<Templates> {
  if (typeof BUNDLED_TEMPLATES !== "undefined") return BUNDLED_TEMPLATES;
  return Object.fromEntries(
    await Promise.all(
      templateNames.map(async (name) => [
        name,
        await readFile(new URL(`../templates/${name}`, import.meta.url), "utf8"),
      ])
    )
  ) as Templates;
}

export function renderTemplates(templates: Templates, name: string): Templates {
  const instance = instanceSettings(name);
  return Object.fromEntries(
    Object.entries(templates).map(([file, text]) => [
      file,
      text
        .replaceAll("{{INSTANCE}}", instance.name)
        .replaceAll("{{DIRECTORY}}", instance.directory)
        .replaceAll("{{SERVICE_USER}}", instance.serviceUser),
    ])
  ) as Templates;
}
