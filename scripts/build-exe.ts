import { $, chalk, fs } from "zx";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

$.verbose = false;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { help: { type: "boolean" } } });
if (values.help) {
  console.log(
    "Build a standalone Linux executable with Bun on PATH. Builds for the current architecture and downloads the matching Bun license notice."
  );
} else {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) {
    throw new Error("Build on Linux x64 or arm64 with the current stable Bun release on PATH.");
  }
  const version = (await $`bun --version`).stdout.trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Use a stable Bun release to build the executable.");
  await $({ stdio: "inherit" })`${process.execPath} ${join(root, "scripts/build.ts")}`;

  // Ship the upstream notice for the runtime actually embedded, without a manually maintained version pin.
  const source = `https://github.com/oven-sh/bun/tree/bun-v${version}`;
  const license = await fetch(`https://raw.githubusercontent.com/oven-sh/bun/bun-v${version}/LICENSE.md`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!license.ok) throw new Error(`Cannot download the Bun license notice (HTTP ${license.status}).`);
  const notice = await license.text();
  if (!notice.includes("MIT")) throw new Error("The Bun license notice is missing its license declaration.");
  await fs.writeFile(join(root, "dist/BUN_LICENSE.md"), `Bun ${version}\nSource: ${source}\n\n${notice}`);

  const output = join(root, "dist", `adapter-skody-setup-linux-${process.arch}`);
  // Keep ESM and explicit config loading. Ambient .env/bunfig files must not change launcher behavior.
  const args = [
    "build",
    join(root, "dist/adapter-skody-setup.mjs"),
    "--compile",
    `--target=bun-linux-${process.arch}`,
    "--format=esm",
    "--define",
    "BUILD_STANDALONE=true",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--no-compile-autoload-tsconfig",
    "--no-compile-autoload-package-json",
    "--outfile",
    output,
  ];
  await $({ stdio: "inherit" })`bun ${args}`;
  await fs.chmod(output, 0o755);
  await $({ stdio: "inherit" })`${output} --help`;
  await $({ stdio: "inherit" })`${output} --version`;
  console.log(chalk.green(`Built and checked ${output} with Bun ${version}`));
}
