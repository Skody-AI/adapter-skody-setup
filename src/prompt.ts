import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { timezoneName, type AdapterConfig } from "./config.ts";

export type Prompt = (label: string, fallback?: string, secret?: boolean) => Promise<string>;

/** readline handles editing; suppress its terminal echo while entering a secret. */
export const prompt: Prompt = async (label, fallback, secret = false) => {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      "Interactive input requires a terminal. For unattended --apply, supply --instance, --config, --api-key-file and --skody-url. Private registries also need --registry-username and --registry-password-file unless credentials are already installed."
    );
  }
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (!muted) process.stdout.write(chunk);
      callback();
    },
  });
  const reader = createInterface({ input: process.stdin, output, terminal: true });
  try {
    return await new Promise<string>((resolve, reject) => {
      reader.once("SIGINT", () => reject(new Error("Setup cancelled.")));
      reader.once("close", () => reject(new Error("Input closed; setup cancelled.")));
      reader.question(`${label}${fallback === undefined ? "" : ` [${fallback}]`}: `, (answer) => {
        resolve(answer || fallback || "");
      });
      muted = secret;
    });
  } finally {
    reader.close();
    if (secret) process.stdout.write("\n");
  }
};

// Common US choices; any other named zone can be entered directly in the same prompt.
const usTimezones = [
  ["Eastern", "America/New_York"],
  ["Central", "America/Chicago"],
  ["Mountain", "America/Denver"],
  ["Pacific", "America/Los_Angeles"],
  ["Arizona (Phoenix)", "America/Phoenix"],
  ["Alaska (Anchorage)", "America/Anchorage"],
  ["Aleutian Islands (Adak)", "America/Adak"],
  ["Hawaii", "Pacific/Honolulu"],
] as const;

/** Validate before asking for SQL settings; only bad entries retry, not cancellation or EOF. */
export async function promptTimezone(ask: Prompt): Promise<string> {
  const menu = [
    "Facility IANA timezone (for ERP timestamps and this instance’s schedule)",
    ...usTimezones.map(([label, zone], index) => `  ${index + 1}. ${label} - ${zone}`),
    "Enter a number or a full IANA timezone (e.g. Europe/London)",
  ].join("\n");
  let retry = "";
  for (;;) {
    // A fresh VM cannot tell us the facility timezone; require an explicit choice.
    const answer = (await ask(retry + menu)).trim();
    const zone = /^\d+$/.test(answer) ? (usTimezones[Number(answer) - 1]?.[1] ?? answer) : answer;
    try {
      return timezoneName(zone);
    } catch {
      retry = `Invalid timezone. Choose 1-${usTimezones.length} or enter a valid IANA name.\n`;
    }
  }
}

async function promptSqlAuthentication(ask: Prompt): Promise<AdapterConfig["ERP_CONNECTION"]["auth"]> {
  const menu = [
    "SQL Server authentication",
    "  1. SQL Server login (username and password)",
    "  2. Windows authentication (domain, username and password)",
    "Choose 1 or 2",
  ].join("\n");
  let retry = "";
  for (;;) {
    const answer = (await ask(retry + menu)).trim();
    if (answer !== "1" && answer !== "2") {
      retry = "Invalid authentication selection.\n";
      continue;
    }
    return {
      ...(answer === "2"
        ? { type: "windows-credentials", domain: await ask("Windows domain (empty for no domain)", "") }
        : { type: "sql-credentials" }),
      username: await ask(answer === "2" ? "SQL Windows username" : "SQL login username"),
      password: await ask("SQL password (hidden)", undefined, true),
    };
  }
}

export async function promptConfig(ask: Prompt): Promise<unknown> {
  return {
    version: 1,
    IANA_TIMEZONE: await promptTimezone(ask),
    ERP_CONNECTION: {
      provider: "jobboss-sqlserver",
      server: await ask("SQL Server hostname"),
      port: Number(await ask("SQL Server port", "1433")),
      database: await ask("SQL database"),
      auth: await promptSqlAuthentication(ask),
      encrypt: true,
    },
  };
}
