import { createInterface } from "node:readline";
import { Writable } from "node:stream";

export type Prompt = (label: string, fallback?: string, secret?: boolean) => Promise<string>;

/** readline handles editing; suppress its terminal echo while entering a secret. */
export const prompt: Prompt = async (label, fallback, secret = false) => {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      "Interactive input requires a terminal. For unattended --apply, supply --config, --api-key-file and --skody-url; registry access also needs --registry-username and --registry-password-file unless credentials are already installed."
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

export async function promptConfig(ask: Prompt): Promise<unknown> {
  return {
    version: 1,
    IANA_TIMEZONE: await ask("Shop IANA timezone", Intl.DateTimeFormat().resolvedOptions().timeZone),
    ERP_CONNECTION: {
      provider: "jobboss-sqlserver",
      server: await ask("SQL Server hostname"),
      port: Number(await ask("SQL Server port", "1433")),
      database: await ask("SQL database"),
      auth: {
        type: "windows-credentials",
        domain: await ask("Windows domain (empty for no domain)", ""),
        username: await ask("SQL Windows username"),
        password: await ask("SQL password (hidden)", undefined, true),
      },
      encrypt: true,
    },
  };
}
