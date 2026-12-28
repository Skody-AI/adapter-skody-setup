import { connect, isIP, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import type { ConnectivityResult, Endpoint } from "./connectivity.ts";

export const probeCommand = "__connectivity-probe";

// OS DNS lookup honors hosts files and corporate search domains, but cannot be canceled.
// Run it in a disposable process so its native resolver cannot outlive the parent's deadline.
export async function runConnectivityProbe(argument: string): Promise<never> {
  const endpoint: Endpoint = JSON.parse(argument);
  if (
    typeof endpoint.host !== "string" ||
    !endpoint.host ||
    !Number.isInteger(endpoint.port) ||
    endpoint.port < 1 ||
    endpoint.port > 65535 ||
    typeof endpoint.tls !== "boolean"
  )
    throw new Error("Invalid connectivity probe endpoint.");

  const result = await new Promise<ConnectivityResult>((resolve) => {
    let stage = isIP(endpoint.host) ? "TCP" : "DNS";
    let socket: Socket | undefined;
    let finished = false;
    const progress = (value: string) => {
      stage = value;
      process.stdout.write(JSON.stringify({ stage }) + "\n");
    };
    const finish = (result: ConnectivityResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(result);
    };
    // Also terminate if the parent disappears; the parent enforces the actual probe deadline.
    const timer = setTimeout(() => finish({ ok: false, detail: `${stage} timed out` }), 10_000);
    const failed = (error: Error & { code?: string }) =>
      finish({
        ok: false,
        detail: `${stage}: ${error.code ?? "connection failed"} — ${JSON.stringify(error.message).slice(1, -1).slice(0, 400)}`,
      });
    try {
      progress(stage);
      const options = { host: endpoint.host, port: endpoint.port };
      socket = endpoint.tls
        ? connectTls({
            ...options,
            servername: isIP(endpoint.host) ? undefined : endpoint.host,
            rejectUnauthorized: true,
          })
        : connect(options);
      socket.once("lookup", (error: Error | null) => {
        if (!error) progress("TCP");
      });
      socket.once("connect", () => progress(endpoint.tls ? "TLS" : "TCP"));
      socket.once(endpoint.tls ? "secureConnect" : "connect", () =>
        finish({ ok: true, detail: `${endpoint.tls ? "TLS verified" : "TCP connected"} (${socket!.remoteAddress})` })
      );
      socket.once("error", failed);
      socket.once("close", () => finish({ ok: false, detail: `${stage}: connection closed before verification` }));
    } catch (error) {
      failed(error as Error);
    }
  });
  // Flush the result before exiting, including when a native DNS lookup is still pending.
  return new Promise<never>(() => {
    process.stdout.write(JSON.stringify({ result }) + "\n", () => process.exit(0));
  });
}
