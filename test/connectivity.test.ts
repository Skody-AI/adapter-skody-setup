import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import {
  aptEndpoints,
  checkConnectivity,
  probeEndpoint as probeInChild,
  readAptEndpoints,
  urlEndpoint,
  type Endpoint,
} from "../src/connectivity.ts";

const probeEndpoint = (endpoint: Endpoint, timeoutMs?: number) =>
  probeInChild(endpoint, timeoutMs, [process.execPath, resolve("dist/adapter-skody-setup.mjs")]);

const temporary = resolve(".agent/temp/tests");
await mkdir(temporary, { recursive: true });

async function listen(t: TestContext, server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as AddressInfo).port;
}

test("TCP preflight reaches a listening ERP port without sending credentials", async (t) => {
  let bytes = 0;
  const port = await listen(
    t,
    createServer((socket) =>
      socket.on("data", (data) => {
        bytes += data.length;
      })
    )
  );
  const result = await probeEndpoint({ label: "ERP", host: "127.0.0.1", port, tls: false });
  assert.equal(result.ok, true);
  assert.match(result.detail, /TCP connected \(127.0.0.1\)/);
  assert.equal(bytes, 0);
});

test("a refused port reports its actual error", async (t) => {
  const server = createServer();
  const port = await listen(t, server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const result = await probeEndpoint({ label: "ERP", host: "127.0.0.1", port, tls: false });
  assert.equal(result.ok, false);
  assert.match(result.detail, /TCP: ECONNREFUSED/);
});

test("a missing DNS name reports DNS failure", async () => {
  const result = await probeEndpoint(
    { label: "ERP", host: "skody-preflight-test.invalid", port: 1433, tls: false },
    500
  );
  assert.equal(result.ok, false);
  assert.match(result.detail, /DNS.*(ENOTFOUND|EAI_AGAIN|timed out)/);
});

test("an unresponsive TLS endpoint is bounded by the overall timeout", async (t) => {
  const port = await listen(t, createServer());
  const start = Date.now();
  const result = await probeEndpoint({ label: "API", host: "127.0.0.1", port, tls: true }, 1000);
  assert.equal(result.ok, false);
  assert.match(result.detail, /TLS timed out/);
  assert.ok(Date.now() - start < 3000);
});

test("a worker that cannot start reports failure instead of hanging", async () => {
  const result = await probeInChild({ label: "ERP", host: "127.0.0.1", port: 1433, tls: false }, 1000, [
    "/nonexistent/skody-setup",
  ]);
  assert.equal(result.ok, false);
  assert.match(result.detail, /Cannot start connectivity probe \(ENOENT\)/);
});

test("reports targets before probing and completed results without waiting for slower endpoints", async () => {
  const logs: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const checking = checkConnectivity(
    [urlEndpoint("ERP", "http://slow.example:1433"), urlEndpoint("API", "https://fast.example")],
    (message) => logs.push(message),
    async (endpoint) => {
      assert.ok(logs.some((line) => line.includes(`CHECKING ${endpoint.label}:`)));
      if (endpoint.host === "slow.example") await blocked;
      return { ok: true, detail: "connected" };
    }
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(logs.some((line) => line.includes("REACHABLE API:")));
  assert.ok(!logs.some((line) => line.includes("REACHABLE ERP:")));
  release();
  assert.equal(await checking, true);
});

test("HTTPS connectivity rejects untrusted server certificates", async (t) => {
  const directory = await mkdtemp(join(temporary, "connectivity-tls-"));
  t.after(() => rm(directory, { recursive: true }));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-days",
      "1",
      "-keyout",
      join(directory, "key.pem"),
      "-out",
      join(directory, "cert.pem"),
    ],
    { stdio: "ignore" }
  );
  const port = await listen(
    t,
    createTlsServer({
      key: await readFile(join(directory, "key.pem")),
      cert: await readFile(join(directory, "cert.pem")),
    })
  );
  const result = await probeEndpoint({ label: "API", host: "127.0.0.1", port, tls: true });
  assert.equal(result.ok, false);
  assert.match(result.detail, /TLS: DEPTH_ZERO_SELF_SIGNED_CERT/);
});

test("APT sources honor enabled entries, continuations, custom ports, and strip URL credentials", async () => {
  const list =
    "# deb https://disabled.invalid noble main\ndeb [signed-by=/key] https://user:private-password@mirror.example:8443/ubuntu noble main\ndeb-src http://archive.example/ubuntu noble main\ndeb cdrom:[Ubuntu]/ noble main\n";
  assert.deepEqual(aptEndpoints(list, false), [
    { label: "APT repository", host: "mirror.example", port: 8443, tls: true },
    { label: "APT repository", host: "archive.example", port: 80, tls: false },
  ]);
  const deb822 =
    "Types: deb\nURIs: https://mirror.example/ubuntu\n http://security.example/ubuntu\nSuites: noble noble-updates\n\nEnabled: no\nURIs: https://disabled.invalid\n\nTypes: deb\nURIs: file:/local/repo\n";
  assert.deepEqual(
    aptEndpoints(deb822, true).map((target) => target.host),
    ["mirror.example", "security.example"]
  );
  assert.deepEqual(urlEndpoint("IPv6", "https://[::1]:8443/a"), { label: "IPv6", host: "::1", port: 8443, tls: true });
});

test("reads only configured APT source files", async (t) => {
  const directory = await mkdtemp(join(temporary, "connectivity-apt-"));
  t.after(() => rm(directory, { recursive: true }));
  await mkdir(join(directory, "sources.list.d"));
  await writeFile(join(directory, "sources.list"), "deb http://archive.example/ubuntu noble main");
  await writeFile(
    join(directory, "sources.list.d/ubuntu.sources"),
    "Types: deb\nURIs: https://security.example/ubuntu\n"
  );
  await writeFile(join(directory, "sources.list.d/disabled.list.bak"), "deb https://disabled.invalid noble main");
  assert.deepEqual(
    (await readAptEndpoints(directory)).map((target) => target.host),
    ["archive.example", "security.example"]
  );
  assert.equal((await readAptEndpoints(directory, true)).at(-1)?.host, "download.docker.com");
  await writeFile(
    join(directory, "sources.list.d/docker.sources"),
    "Types: deb\nURIs: https://docker-mirror.example/ubuntu\n"
  );
  const mirrored = await readAptEndpoints(directory, true);
  assert.ok(mirrored.some((target) => target.host === "docker-mirror.example"));
  assert.ok(!mirrored.some((target) => target.host === "download.docker.com"));
});

test("deduplicates endpoints and reports every failure before returning", async () => {
  const calls: string[] = [];
  const logs: string[] = [];
  const targets = [
    urlEndpoint("APT", "https://mirror.example/a"),
    urlEndpoint("APT", "https://mirror.example/b"),
    urlEndpoint("API", "https://api.example"),
  ];
  assert.equal(
    await checkConnectivity(
      targets,
      (message) => logs.push(message),
      async (endpoint) => {
        calls.push(endpoint.host);
        return {
          ok: endpoint.host === "api.example",
          detail: endpoint.host === "api.example" ? "TLS verified" : "DNS: ENOTFOUND",
        };
      }
    ),
    false
  );
  assert.deepEqual(calls, ["mirror.example", "api.example"]);
  assert.match(logs.join("\n"), /FAILED APT: mirror.example:443.*ENOTFOUND/);
  assert.match(logs.join("\n"), /REACHABLE API: api.example:443/);
});
