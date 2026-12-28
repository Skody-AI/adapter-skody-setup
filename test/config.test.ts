import assert from "node:assert/strict";
import { test } from "node:test";
import {
  apiKey,
  imageName,
  parseConfig,
  pullPolicy,
  readEnv,
  registryHost,
  tenantOrigin,
  validateConfig,
} from "../src/config.ts";
import { promptConfig } from "../src/prompt.ts";
import { loadTemplates } from "../src/templates.ts";

const example = JSON.parse((await loadTemplates())["adapter.config.example.json"]);

test("import retains VPN and customer extension fields", () => {
  const input = { ...example, VPN: { provider: "host-managed" }, CUSTOM: { enabled: true } };
  assert.deepEqual(parseConfig(JSON.stringify(input)), input);
});

test("SQL login configurations do not require a Windows domain", () => {
  const input = structuredClone(example);
  input.ERP_CONNECTION.auth = { type: "sql-credentials", username: "sql-reader", password: "sql-secret" };
  assert.deepEqual(parseConfig(JSON.stringify(input)), input);
  for (const field of ["username", "password"]) {
    const invalid = structuredClone(input);
    invalid.ERP_CONNECTION.auth[field] = "";
    assert.throws(
      () => validateConfig(invalid),
      (error: Error) => !error.message.includes("sql-secret")
    );
  }
});

test("rejects malformed runner settings without printing the supplied secret", () => {
  assert.throws(
    () => parseConfig('{"password":"do-not-log"'),
    (error: Error) => !error.message.includes("do-not-log")
  );
  for (const alter of [
    (value: any) => (value.version = 2),
    (value: any) => (value.IANA_TIMEZONE = "not/a/timezone"),
    (value: any) => (value.IANA_TIMEZONE = "+01:00"),
    (value: any) => (value.ERP_CONNECTION.port = 65536),
    (value: any) => (value.ERP_CONNECTION.auth.type = "sql-password"),
    (value: any) => (value.ERP_CONNECTION.auth.password = "do-not-log\ninvalid"),
    (value: any) => (value.ERP_CONNECTION.encrypt = "false"),
  ]) {
    const input = structuredClone(example);
    alter(input);
    assert.throws(
      () => validateConfig(input),
      (error: Error) => !error.message.includes("do-not-log")
    );
  }
});

test("only literal, supported values reach the deployment .env", () => {
  assert.equal(tenantOrigin("https://tenant.example.com/"), "https://tenant.example.com");
  for (const url of [
    "http://tenant.example.com",
    "https://user:pass@tenant.example.com",
    "https://tenant.example.com/path",
    "https://tenant.example.com?token=secret",
  ]) {
    assert.throws(() => tenantOrigin(url));
  }
  for (const image of ["-image", "image;touch file", "image$(id)", "image\nmalicious"])
    assert.throws(() => imageName(image));
  assert.equal(imageName("registry.example/adapter:sha-abcdef"), "registry.example/adapter:sha-abcdef");
  assert.throws(() => apiKey("one two"));
  const env = "ADAPTER_IMAGE=runner:local\nSKODY_URL=https://tenant.example.com\nRUNNER_RETENTION_DAYS=7\n";
  assert.equal(readEnv(env).RUNNER_RETENTION_DAYS, "7");
  for (const extra of [
    "ADAPTER_IMAGE=other",
    "OTHER=$(touch file)",
    "RUNNER_TIMEOUT_SECONDS=0",
    "RUNNER_TIMEOUT_SECONDS=999999999",
    "RUNNER_PULL_POLICY=missing",
  ]) {
    assert.throws(() => readEnv(env + extra));
  }
});

test("pull policy requires an explicit registry for remote images", () => {
  assert.equal(pullPolicy("always"), "always");
  assert.equal(pullPolicy("never"), "never");
  assert.throws(() => pullPolicy("sometimes"));
  assert.equal(registryHost("registry.azurecr.us/canonical/runner:stable"), "registry.azurecr.us");
  assert.equal(registryHost("registry.azurecr.us/canonical/runner@sha256:abc"), "registry.azurecr.us");
  for (const image of ["runner:local", "team/runner:latest", "user:secret@host/runner", "registry.azurecr.us/"])
    assert.throws(() => registryHost(image));
});

test("interactive Windows authentication hides the password and keeps TLS verification enabled", async () => {
  const answers = ["invalid-zone", "2", "sql.local", "1433", "Production", "2", "CUSTOMER", "reader", "secret-value"];
  const hidden: string[] = [];
  const prompts: string[] = [];
  const config = validateConfig(
    await promptConfig(async (label, fallback, secret) => {
      prompts.push(label);
      if (label.includes("Shop IANA timezone")) {
        assert.equal(fallback, undefined, "the VM timezone must not silently become the shop timezone");
        assert.match(label, /VM scheduling/);
      }
      if (secret) hidden.push(label);
      return answers.shift()!;
    })
  );
  assert.match(prompts[1], /Invalid timezone/);
  assert.equal(prompts[2], "SQL Server hostname", "ask for SQL settings only after accepting the timezone");
  assert.equal(config.IANA_TIMEZONE, "America/Chicago");
  assert.deepEqual(hidden, ["SQL password (hidden)"]);
  assert.equal(config.ERP_CONNECTION.encrypt, true);
  assert.equal(config.ERP_CONNECTION.trustServerCertificate, undefined);
  assert.equal(config.ERP_CONNECTION.auth.password, "secret-value");
  assert.equal(config.ERP_CONNECTION.auth.type, "windows-credentials");
});

test("interactive SQL authentication retries invalid choices and never asks for a domain", async () => {
  const answers = ["2", "sql.local", "1433", "Production", "", "wrong", "1", "sql-reader", "sql-secret"];
  const prompts: string[] = [];
  const hidden: string[] = [];
  const config = validateConfig(
    await promptConfig(async (label, _fallback, secret) => {
      prompts.push(label);
      if (secret) hidden.push(label);
      assert.ok(answers.length, "unexpected prompt");
      return answers.shift()!;
    })
  );
  assert.equal(answers.length, 0);
  assert.equal(prompts.filter((label) => label.includes("Invalid authentication selection")).length, 2);
  assert.equal(
    prompts.some((label) => label.startsWith("Windows domain")),
    false
  );
  assert.equal(
    prompts.some((label) => label === "SQL Windows username"),
    false
  );
  assert.deepEqual(config.ERP_CONNECTION.auth, {
    type: "sql-credentials",
    username: "sql-reader",
    password: "sql-secret",
  });
  assert.deepEqual(hidden, ["SQL password (hidden)"]);
  assert.equal(config.ERP_CONNECTION.encrypt, true);
  assert.equal(config.ERP_CONNECTION.trustServerCertificate, undefined);
});
