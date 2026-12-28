import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { isIP } from "node:net";
import { createInterface } from "node:readline";
import { chalk } from "zx";
import { probeCommand } from "./connectivity-worker.ts";

export interface Endpoint {
  label: string;
  host: string;
  port: number;
  tls: boolean;
}

export interface ConnectivityResult {
  ok: boolean;
  detail: string;
}

export function urlEndpoint(label: string, value: string): Endpoint {
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Expected an HTTP(S) endpoint.");
  return {
    label,
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
    tls: url.protocol === "https:",
  };
}

/** Check DNS, TCP and (for HTTPS) certificate-verified TLS without sending credentials or installing tools. */
export function probeEndpoint(
  endpoint: Endpoint,
  timeoutMs = 10_000,
  command: [string, ...string[]] = [process.execPath]
): Promise<ConnectivityResult> {
  return new Promise((resolve) => {
    let stage = isIP(endpoint.host) ? "TCP" : "DNS";
    let result: ConnectivityResult | undefined;
    const child = spawn(command[0], [...command.slice(1), probeCommand, JSON.stringify(endpoint)], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const timer = setTimeout(() => {
      result = { ok: false, detail: `${stage} timed out after ${timeoutMs / 1000}s` };
      child.kill("SIGKILL");
    }, timeoutMs);
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (result) return;
      try {
        const message = JSON.parse(line);
        if (["DNS", "TCP", "TLS"].includes(message.stage)) stage = message.stage;
        if (typeof message.result?.ok === "boolean" && typeof message.result.detail === "string")
          result = message.result;
      } catch {
        // An invalid/missing worker result is reported when the child exits.
      }
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      result = { ok: false, detail: `Cannot start connectivity probe (${error.code ?? "unknown error"})` };
    });
    child.once("close", () => {
      clearTimeout(timer);
      lines.close();
      // Reap the worker before returning: no sockets or native DNS lookups survive the check.
      resolve(result ?? { ok: false, detail: `${stage}: connectivity probe exited without a result` });
    });
  });
}

/** APT supports both traditional .list files and Ubuntu's deb822 .sources format. */
export function aptEndpoints(contents: string, deb822: boolean): Endpoint[] {
  const uris = deb822
    ? contents.split(/\r?\n\s*\r?\n/).flatMap((stanza) => {
        const folded = stanza.replace(/\r?\n[ \t]+/g, " ");
        if (/^Enabled:\s*no\s*$/im.test(folded)) return [];
        return (/^URIs:\s*(.*)$/im.exec(folded)?.[1] ?? "").trim().split(/\s+/);
      })
    : [...contents.matchAll(/^\s*deb(?:-src)?\s+(?:\[[^\]]*\]\s+)?(\S+)/gm)].map((match) => match[1]);
  return uris.filter((uri) => /^https?:\/\//.test(uri)).map((uri) => urlEndpoint("APT repository", uri));
}

export async function readAptEndpoints(directory = "/etc/apt", dockerRepository = false): Promise<Endpoint[]> {
  const names = await readdir(join(directory, "sources.list.d")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const paths = [
    "sources.list",
    ...names
      .filter((name) => /\.(list|sources)$/.test(name))
      .sort()
      .map((name) => `sources.list.d/${name}`),
  ];
  const endpoints: Endpoint[] = [];
  let dockerConfigured = false;
  for (const path of paths) {
    const contents = await readFile(join(directory, path), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    endpoints.push(...aptEndpoints(contents, path.endsWith(".sources")));
    if (["sources.list.d/docker.sources", "sources.list.d/docker.list"].includes(path) && contents)
      dockerConfigured = true;
  }
  // Match installPackages: keep an administrator's configured Docker repository.
  if (dockerRepository && !dockerConfigured)
    endpoints.push(urlEndpoint("Docker packages", "https://download.docker.com"));
  return endpoints;
}

export async function checkConnectivity(
  endpoints: Endpoint[],
  log: (message: string) => void,
  probe: typeof probeEndpoint = probeEndpoint
): Promise<boolean> {
  const unique = new Map<string, Endpoint>();
  for (const endpoint of endpoints) unique.set(`${endpoint.host}:${endpoint.port}:${endpoint.tls}`, endpoint);
  const targets = [...unique.values()];
  if (!targets.length) {
    log(chalk.dim("No configured endpoints to check in this phase."));
    return true;
  }
  log("Checking DNS and TCP/TLS connectivity (10s maximum per endpoint).");
  const results = await Promise.all(
    targets.map(async (endpoint) => {
      log(`  ${chalk.blue("CHECKING")} ${endpoint.label}: ${chalk.cyan(`${endpoint.host}:${endpoint.port}`)}`);
      const result = await probe(endpoint);
      log(
        `  ${result.ok ? chalk.green("REACHABLE") : chalk.red("FAILED")} ${endpoint.label}: ${chalk.cyan(`${endpoint.host}:${endpoint.port}`)} — ${result.ok ? chalk.dim(result.detail) : chalk.red(result.detail)}`
      );
      return result;
    })
  );
  return results.every((result) => result.ok);
}
