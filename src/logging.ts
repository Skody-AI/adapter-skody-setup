// Logging helpers copied from canonical for the standalone setup launcher.
type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
  timestamp: string;
  level: LogLevel;
  message: string;
  metadata?: unknown;
}

interface PreparedLogRecord {
  record: LogRecord;
  line: string;
}

type LogRecordPreparationProblem = { record: LogRecord; originalBytes: number } | { error: unknown };

interface LogRecordPreparationOptions {
  maxBytes: number;
  fallback: (problem: LogRecordPreparationProblem) => LogRecord;
}

/** Prepare once for every sink; each logger chooses its size limit and fallback. */
export function prepareLogRecord(
  createRecord: () => LogRecord,
  { maxBytes, fallback }: LogRecordPreparationOptions
): PreparedLogRecord | null {
  const encoder = new TextEncoder();
  const serialize = (record: LogRecord): PreparedLogRecord => {
    const normalized = { ...record, metadata: normalizeLogMetadata(record.metadata) };
    return { record: normalized, line: JSON.stringify(normalized) + "\n" };
  };
  let problem: LogRecordPreparationProblem;
  try {
    // Creating the record here also catches getters that throw while metadata is merged.
    const prepared = serialize(createRecord());
    const originalBytes = encoder.encode(prepared.line).byteLength;
    if (originalBytes <= maxBytes) return prepared;
    problem = { record: prepared.record, originalBytes };
  } catch (error) {
    problem = { error };
  }

  // Apply the caller's fallback once, then check it against the same byte limit.
  const prepared = serialize(fallback(problem));
  return encoder.encode(prepared.line).byteLength <= maxBytes ? prepared : null;
}

/**
 * Extract error attributes from an Error object using OpenTelemetry semantic conventions.
 * Uses the standard exception.* attribute names defined in the OTEL spec:
 * - exception.type: The type/class name of the exception
 * - exception.message: The exception message
 * - exception.stacktrace: The stack trace
 * Nested causes use the existing Skody attribute layout, including exception.cause.*.
 *
 * Includes cycle detection and depth limiting to prevent infinite recursion.
 */
function extractErrorAttributes(
  error: Error,
  prefix: string = "",
  seen: WeakSet<Error> = new WeakSet(),
  depth: number = 0,
  maxDepth: number = 5
): Record<string, string> {
  const keyPrefix = prefix ? `${prefix}_` : "";
  const attributes: Record<string, string> = {
    [`${keyPrefix}exception.type`]: error.constructor.name,
    [`${keyPrefix}exception.message`]: error.message,
  };

  // Native errors such as ENOSPC carry their diagnostic code outside the message and cause.
  const code = (error as Error & { code?: unknown }).code;
  if (typeof code === "string" || typeof code === "number") {
    attributes[`${keyPrefix}exception.code`] = String(code);
  }

  if (error.stack) {
    attributes[`${keyPrefix}exception.stacktrace`] = error.stack;
  }

  if (depth >= maxDepth) {
    attributes[`${keyPrefix}exception.cause_truncated`] = "max_depth_reached";
    return attributes;
  }

  if (seen.has(error)) {
    attributes[`${keyPrefix}exception.cause_truncated`] = "cycle_detected";
    return attributes;
  }
  seen.add(error);

  if (error.cause instanceof Error) {
    Object.assign(
      attributes,
      extractErrorAttributes(error.cause, `${keyPrefix}exception.cause`, seen, depth + 1, maxDepth)
    );
  } else if (error.cause !== undefined) {
    // Flatten object causes so nested Errors retain their details instead of becoming {}.
    if (typeof error.cause === "object" && error.cause !== null) {
      const entries = Object.entries(error.cause as Record<string, unknown>);
      if (entries.length === 0) {
        // Objects such as Date may serialize usefully without enumerable properties.
        try {
          attributes[`${keyPrefix}exception.cause`] = JSON.stringify(error.cause);
        } catch {
          attributes[`${keyPrefix}exception.cause`] =
            `[Unserializable: ${Object.prototype.toString.call(error.cause)}]`;
        }
      } else {
        for (const [key, value] of entries) {
          const causeKey = `${keyPrefix}exception.cause.${key}`;
          if (value instanceof Error) {
            Object.assign(attributes, extractErrorAttributes(value, causeKey, seen, depth + 1, maxDepth));
          } else if (value === null || value === undefined) {
            continue;
          } else if (typeof value === "object") {
            try {
              attributes[causeKey] = JSON.stringify(value);
            } catch {
              attributes[causeKey] = `[Unserializable: ${Object.prototype.toString.call(value)}]`;
            }
          } else {
            attributes[causeKey] = String(value);
          }
        }
      }
    } else {
      attributes[`${keyPrefix}exception.cause`] = String(error.cause);
    }
  }

  return attributes;
}

function normalizeNonPlainObject(value: object): unknown {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined
      ? `[Unserializable: ${Object.prototype.toString.call(value)}]`
      : JSON.parse(serialized);
  } catch {
    return `[Unserializable: ${Object.prototype.toString.call(value)}]`;
  }
}

/**
 * Normalize structured log metadata while preserving nested Error details.
 * JSON.stringify alone would collapse Error instances to {} in job logs and NDJSON.
 */
function normalizeLogMetadata(value: unknown, ancestors: Set<object> = new Set()): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (value instanceof Error) {
    return extractErrorAttributes(value);
  }

  if (typeof value !== "object") {
    return String(value);
  }

  if (ancestors.has(value)) {
    return "[Circular]";
  }

  // Track the current traversal path so repeated references are not mistaken for cycles.
  if (Array.isArray(value)) {
    ancestors.add(value);
    try {
      return value.map((entry) => normalizeLogMetadata(entry, ancestors));
    } finally {
      ancestors.delete(value);
    }
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return normalizeNonPlainObject(value);
  }

  ancestors.add(value);
  try {
    const normalized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) {
        continue;
      }

      if (entry instanceof Error) {
        Object.assign(normalized, extractErrorAttributes(entry, key));
        continue;
      }

      normalized[key] = normalizeLogMetadata(entry, ancestors);
    }

    return normalized;
  } finally {
    ancestors.delete(value);
  }
}

/** Styling stays with the sink so the shared formatter has no runtime dependencies. */
type ConsoleLogLevel = LogLevel | "critical" | "event";
type ConsoleStyle = "gray" | "red" | "bold" | "yellow" | "cyan" | "blue" | "magenta";

interface ConsoleFormatOptions {
  timestamp?: string;
  style?: (format: ConsoleStyle | ConsoleStyle[], text: string) => string;
}

const consoleLevelStyles: Record<ConsoleLogLevel, ConsoleStyle | ConsoleStyle[]> = {
  critical: ["red", "bold"],
  error: "red",
  warn: "yellow",
  event: "cyan",
  info: "blue",
  debug: "magenta",
};

/** Format attributes as readable key-value pairs with gray keys. */
function formatAttributes(attributes: object | null, gray: (text: string) => string): string {
  if (attributes === null || attributes === undefined) {
    return "";
  }

  const pairs: string[] = [];

  for (const [key, value] of Object.entries(attributes)) {
    // Skip null, undefined, and stacktraces (too verbose for console)
    if (value === null || value === undefined || key.includes("stacktrace")) {
      continue;
    }

    // Use the same flattened cause details as telemetry, while omitting console stack traces.
    if (value instanceof Error) {
      const { [`${key}_exception.stacktrace`]: _stacktrace, ...errorAttributes } = extractErrorAttributes(value, key);
      for (const [errorKey, errorValue] of Object.entries(errorAttributes)) {
        if (errorValue === null || errorValue === undefined || errorKey.includes("stacktrace")) {
          continue;
        }
        pairs.push(`${gray(errorKey)}: ${String(errorValue)}`);
      }
      continue;
    }

    let formattedValue: string;
    if (typeof value === "object") {
      formattedValue = JSON.stringify(value);
    } else {
      formattedValue = String(value);
    }

    pairs.push(`${gray(key)}: ${formattedValue}`);
  }

  return pairs.length > 0 ? ` ${pairs.join(", ")}` : "";
}

function formatErrorAttributes(error: Error, gray: (text: string) => string): string {
  // Keep console output single-line; stack traces remain available in structured telemetry.
  const { "exception.stacktrace": _stacktrace, ...attributes } = extractErrorAttributes(error);
  return formatAttributes(attributes, gray);
}

/** Format a console line using the same layout as the runner. */
export function formatConsoleMessage(
  level: ConsoleLogLevel,
  message: string,
  args: unknown[] = [],
  options: ConsoleFormatOptions = {}
): string {
  const style = options.style ?? ((_format, text) => text);
  const gray = (text: string) => style("gray", text);
  const timestamp = gray(options.timestamp ?? new Date().toISOString());
  const coloredLevel = style(consoleLevelStyles[level], level);

  const formattedArgs =
    args.length > 0
      ? args
          .map((arg) => {
            if (arg === null) {
              return ` ${gray("null")}`;
            }
            if (arg === undefined) {
              return ` ${gray("undefined")}`;
            }
            if (arg instanceof Error) {
              return formatErrorAttributes(arg, gray);
            }
            if (typeof arg === "object") {
              return formatAttributes(arg, gray);
            }
            return ` ${String(arg)}`;
          })
          .join("")
      : "";

  return `${timestamp} ${coloredLevel}: ${message}${formattedArgs}`;
}
