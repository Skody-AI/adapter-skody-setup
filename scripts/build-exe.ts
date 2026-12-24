import { $, chalk, fs } from "zx";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

// Adapted from Skody-AI/entra-skody-setup: embed the ES module using Node's SEA builder.
$.verbose = false;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { "node-license": { type: "string" }, help: { type: "boolean" } } });
if (values.help) {
  console.log(
    "Build a Linux executable with Node >=25.5.0. Optional: --node-license <path>. Builds for the current architecture; no downloads or installs."
  );
} else {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (process.platform !== "linux" || major < 25 || (major === 25 && minor < 5)) {
    throw new Error(
      "Build on Linux with Node >=25.5.0 for --build-sea. Use the current Node LTS release for distribution."
    );
  }
  const license = resolve(values["node-license"] ?? join(dirname(process.execPath), "..", "LICENSE"));
  if (!(await fs.readFile(license, "utf8")).trim()) throw new Error("The build runtime's Node LICENSE is required.");
  await $({ stdio: "inherit" })`${process.execPath} ${join(root, "scripts/build.ts")}`;

  const temporary = join(root, ".agent/temp/sea");
  await fs.ensureDir(temporary);
  const output = join(root, "dist", `adapter-skody-setup-linux-${process.arch}`);
  const config = join(temporary, "sea-config.json");
  await fs.writeJson(
    config,
    {
      main: join(root, "dist/adapter-skody-setup.mjs"),
      mainFormat: "module",
      executable: process.execPath,
      output,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
      execArgvExtension: "none",
      assets: {
        LICENSE: join(root, "LICENSE"),
        THIRD_PARTY_NOTICES: join(root, "dist/THIRD_PARTY_NOTICES.txt"),
        NODE_LICENSE: license,
      },
    },
    { spaces: 2 }
  );
  await $({ stdio: "inherit" })`${process.execPath} --build-sea ${config}`;
  // Do not inherit writable/executable modes from the build machine's Node distribution.
  await fs.chmod(output, 0o755);
  await fs.copyFile(license, join(root, "dist/NODE_LICENSE.txt"));
  await fs.chmod(join(root, "dist/NODE_LICENSE.txt"), 0o644);
  await $({ stdio: "inherit" })`${output} --help`;
  await $({ stdio: "inherit" })`${output} --version`;
  console.log(chalk.green(`Built and checked ${output}`));
}
