import { constants, createReadStream } from "node:fs";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { formatConsoleMessage, prepareLogRecord, type LogRecord } from "./logging.ts";
import { tenantOrigin } from "./config.ts";

export type LauncherEvent = "execution.finished" | "execution.skipped" | "launcher.error" | "launcher.finished";

interface Context {
  directory: string;
  executionId: string;
  startTime: string;
  mode?: "snapshot" | "delta";
  consoleFile: FileHandle;
  env: () => NodeJS.ProcessEnv;
  fetch: typeof fetch;
}

/** The launcher reports its own result; the container owns snapshot diagnostics. */
export class LauncherDiagnostics {
  private readonly path: string;
  private readonly context: Context;

  constructor(context: Context) {
    this.context = context;
    this.path = join(context.directory, "data/runs", context.executionId, "diagnostics.ndjson");
  }

  /** Avoid a second failure report when the container already recorded its outcome. */
  async finished(): Promise<boolean> {
    const input = createReadStream(this.path);
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        try {
          if (JSON.parse(line).metadata?.event === "execution.finished") return true;
        } catch {
          /* A partial line must not hide earlier complete records. */
        }
      }
    } catch {
      // Unavailable diagnostics cannot replace Docker's original exit code.
    } finally {
      lines.close();
      input.destroy();
    }
    return false;
  }

  /** Reporting is best effort and never changes the command's exit code. */
  async report(event: LauncherEvent, code: number, message: string, step: string, error?: unknown): Promise<void> {
    const { consoleFile, executionId, startTime } = this.context;
    try {
      const level = event === "execution.skipped" ? "warn" : code === 0 ? "info" : "error";
      const metadata = {
        executionId,
        ...(this.context.mode ? { mode: this.context.mode } : {}),
        startTime,
        duration: Date.now() - Date.parse(startTime),
        event,
        stage: event === "launcher.finished" ? "launcher" : "startup",
        step,
        ...(event.startsWith("launcher.") ? { launcherExitCode: code } : { exitCode: code }),
        ...(event === "execution.skipped" ? { reason: "overlap" } : {}),
      };
      const record: LogRecord = { timestamp: new Date().toISOString(), level, message, metadata };
      // Success and overlap stay brief. Capture a bounded console tail only for failures.
      const details = level === "error" ? { error, ...(await this.consoleTail()) } : {};
      const prepared = prepareLogRecord(() => ({ ...record, metadata: { ...metadata, ...details } }), {
        maxBytes: 64 * 1024,
        fallback: () => ({ ...record, metadata: { ...metadata, truncated: true } }),
      });
      if (!prepared) throw new Error("Cannot prepare launcher diagnostics.");
      await consoleFile.write(
        formatConsoleMessage(level, message, [{ executionId, duration: metadata.duration }], {
          timestamp: record.timestamp,
        }) + "\n"
      );
      const file = await open(
        this.path,
        constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
        0o600
      );
      try {
        await file.write(prepared.line);
      } finally {
        await file.close();
      }
      await this.upload(prepared.line);
    } catch {
      await consoleFile
        .write(formatConsoleMessage("error", "Cannot write launcher diagnostics.") + "\n")
        .catch(() => {});
    }
  }

  private async consoleTail() {
    const { consoleFile } = this.context;
    const size = (await consoleFile.stat()).size;
    const tail = Buffer.alloc(Math.min(size, 8192));
    const { bytesRead } = await consoleFile.read(tail, 0, tail.length, Math.max(0, size - tail.length));
    return {
      truncated: size > tail.length,
      output:
        (size > tail.length ? "[TRUNCATED: last 8192 bytes]\n" : "") +
        stripVTControlCharacters(tail.subarray(0, bytesRead).toString("utf8")),
    };
  }

  private async upload(line: string): Promise<void> {
    const { directory, executionId, consoleFile, env, fetch } = this.context;
    let warning = "Launcher diagnostics remain local; upload was unavailable.";
    try {
      const origin = tenantOrigin(env().SKODY_URL ?? "");
      const key = (await readFile(join(directory, "secrets/skody-api-key"), "utf8")).trim();
      if (!/^[A-Za-z0-9._-]+$/.test(key)) return;
      const response = await fetch(`${origin}/api/integrations/canonical/v1/executions/${executionId}/logs`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-ndjson" },
        body: line,
      });
      await response.body?.cancel();
      if (response.ok) return;
      warning = `Launcher diagnostics upload failed (HTTP ${response.status}).`;
    } catch {
      // Missing credentials and network failures leave the original record locally.
    }
    // Upload warnings stay local; do not recursively send another record.
    await consoleFile.write(formatConsoleMessage("warn", warning) + "\n");
  }
}
