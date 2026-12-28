export interface AdapterConfig {
  version: 1;
  IANA_TIMEZONE: string;
  ERP_CONNECTION: {
    provider: "jobboss-sqlserver";
    server: string;
    port: number;
    database: string;
    auth:
      | { type: "windows-credentials"; domain: string; username: string; password: string }
      | { type: "sql-credentials"; username: string; password: string };
    encrypt?: boolean;
    trustServerCertificate?: boolean;
  };
  [key: string]: unknown;
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object.`);
  return value as Record<string, unknown>;
}

export function text(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && !value.trim()) || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${field} must be a valid string.`);
  }
  return value;
}

/** Validate the runner's public config contract without discarding VPN or extension fields. */
export function validateConfig(value: unknown): AdapterConfig {
  const config = object(value, "Config");
  if (config.version !== 1) throw new Error("adapter.config.json must declare version 1.");
  const erp = object(config.ERP_CONNECTION, "ERP_CONNECTION");
  if (erp.provider !== "jobboss-sqlserver") throw new Error("ERP_CONNECTION.provider must be jobboss-sqlserver.");
  for (const field of ["server", "database"]) text(erp[field], `ERP_CONNECTION.${field}`);
  if (!Number.isInteger(erp.port) || Number(erp.port) < 1 || Number(erp.port) > 65535) {
    throw new Error("SQL port must be an integer between 1 and 65535.");
  }
  for (const field of ["encrypt", "trustServerCertificate"]) {
    if (erp[field] !== undefined && typeof erp[field] !== "boolean")
      throw new Error(`ERP_CONNECTION.${field} must be boolean.`);
  }
  const auth = object(erp.auth, "ERP_CONNECTION.auth");
  if (auth.type !== "windows-credentials" && auth.type !== "sql-credentials")
    throw new Error("ERP_CONNECTION.auth.type must be windows-credentials or sql-credentials.");
  if (auth.type === "windows-credentials") text(auth.domain, "SQL domain", true);
  text(auth.username, "SQL username");
  text(auth.password, "SQL password");
  timezoneName(config.IANA_TIMEZONE);
  return config as unknown as AdapterConfig;
}

/** Normalize facility timezone aliases and casing without rewriting imported JSON. */
export function timezoneName(value: unknown): string {
  const zone = text(value, "IANA_TIMEZONE");
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
    // Fixed offsets do not carry the facility's daylight-saving rules; require a named zone.
    if (/^[+-]/.test(resolved)) throw new Error();
    return resolved;
  } catch {
    throw new Error("IANA_TIMEZONE must be a valid IANA timezone.");
  }
}

export function parseConfig(contents: string): AdapterConfig {
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw new Error("adapter.config.json must contain valid JSON.");
  }
  return validateConfig(value);
}

export function tenantOrigin(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
      throw new Error();
    // Keep settings literal and compatible with both Node dotenv and Docker Compose.
    if (!/^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?$/.test(url.origin)) throw new Error();
    return url.origin;
  } catch {
    throw new Error("Skody tenant base URL must use https://, without a path or credentials.");
  }
}

export function imageName(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(value))
    throw new Error("Image must be a Docker image reference without shell expressions.");
  return value;
}

export function apiKey(value: string): string {
  const key = value.trim();
  if (!key || /\s|[\x00-\x1f\x7f]/.test(key)) throw new Error("The API-key file must contain one key.");
  return key;
}

export function readEnv(contents: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of contents.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const match =
      /^(ADAPTER_IMAGE|SKODY_URL|RUNNER_PULL_POLICY|RUNNER_TIMEOUT_SECONDS|RUNNER_RETENTION_DAYS|RUNNER_UID|RUNNER_GID)=([^\s'"`$\\;|&<>]+)$/.exec(
        line
      );
    if (!match || values[match[1]] !== undefined)
      throw new Error("Existing .env must use unique, literal runner KEY=value assignments.");
    values[match[1]] = match[2];
  }
  imageName(values.ADAPTER_IMAGE ?? "");
  tenantOrigin(values.SKODY_URL ?? "");
  if (values.RUNNER_PULL_POLICY !== undefined) pullPolicy(values.RUNNER_PULL_POLICY);
  for (const key of ["RUNNER_TIMEOUT_SECONDS", "RUNNER_RETENTION_DAYS"]) {
    if (values[key] === undefined) continue;
    const value = Number(values[key]);
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483)
      throw new Error(`${key} must be a positive integer within the runner's supported range.`);
  }
  return values;
}
export const defaultImage = "skodypublicacr.azurecr.us/canonical/runner:stable";

export function pullPolicy(value: string): "always" | "never" {
  if (value !== "always" && value !== "never") throw new Error("Pull policy must be always or never.");
  return value;
}

/** Credentials go to the explicit registry in the image, never an inferred Docker Hub host. */
export function registryHost(image: string): string {
  const [host, repository] = imageName(image).split("/");
  if (
    !repository ||
    !/^[A-Za-z0-9][A-Za-z0-9.-]*(?::[0-9]+)?$/.test(host) ||
    !(host.includes(".") || host.includes(":") || host === "localhost")
  ) {
    throw new Error("Pulling requires a registry-qualified image. Use --pull-policy never for a local image.");
  }
  return host;
}
