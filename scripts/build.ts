import { build } from "esbuild";
import { $, chalk, fs } from "zx";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { templateNames } from "../src/templates.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Source archives and container builds can carry the same identity without copying .git.
let revision = process.env.SOURCE_REVISION;
let commitDate = process.env.GIT_COMMIT_DATE;
let dirty = process.env.SOURCE_DIRTY;
if (revision !== undefined || commitDate !== undefined || dirty !== undefined) {
  if (
    !revision ||
    !/^[a-f0-9]{40}$/.test(revision) ||
    !commitDate ||
    !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(commitDate) ||
    !Number.isFinite(Date.parse(commitDate)) ||
    (dirty !== undefined && dirty !== "true" && dirty !== "false")
  )
    throw new Error(
      "Supply SOURCE_REVISION as a full Git SHA and GIT_COMMIT_DATE as an ISO timestamp; SOURCE_DIRTY may be true or false."
    );
} else {
  const git = $({ cwd: root, quiet: true, nothrow: true });
  const head = await git`git rev-parse HEAD`;
  revision = head.exitCode === 0 ? head.stdout.trim() : "uncommitted";
  commitDate = head.exitCode === 0 ? (await git`git show -s --format=%cI ${revision}`).stdout.trim() : "";
  const changes = head.exitCode === 0 ? await git`git status --porcelain --untracked-files=normal -- .` : undefined;
  dirty = !changes || changes.exitCode !== 0 || changes.stdout.trim() ? "true" : "false";
}
const identity = {
  revision,
  commitDate,
  builtAt: new Date().toISOString(),
  dirty: dirty === "true",
};
const templates = Object.fromEntries(
  await Promise.all(templateNames.map(async (name) => [name, await fs.readFile(join(root, "templates", name), "utf8")]))
);
const output = join(root, "dist", "adapter-skody-setup.mjs");
await fs.ensureDir(dirname(output));

// Bundle the CLI and its dependencies into one distributable ES module.
const result = await build({
  absWorkingDir: root,
  entryPoints: ["src/cli.ts"],
  outfile: output,
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  metafile: true,
  define: { BUNDLED_TEMPLATES: JSON.stringify(templates), BUILD_IDENTITY: JSON.stringify(identity) },
  legalComments: "external",
  // Bundled CommonJS dependencies use require() to load Node's built-in modules.
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire as __bundleCreateRequire } from "node:module";\nconst require = __bundleCreateRequire(import.meta.url);',
  },
  logLevel: "warning",
});

// Keep dependency license texts alongside the self-contained JS distribution.
interface PackageMetadata {
  name: string;
  version: string;
  license?: string;
}

const packages = new Map<string, PackageMetadata>();
// Collect licenses only for dependencies that actually enter the bundle.
for (const input of Object.keys(result.metafile.inputs)) {
  if (!input.replaceAll("\\", "/").includes("node_modules/")) continue;
  let directory = dirname(resolve(root, input));
  while (dirname(directory) !== directory) {
    try {
      const pkg: PackageMetadata = await fs.readJson(join(directory, "package.json"));
      if (pkg.name) packages.set(directory, pkg);
      break;
    } catch {
      directory = dirname(directory);
    }
  }
}

const notices: string[] = [];
for (const [directory, pkg] of [...packages].sort((a, b) => a[1].name.localeCompare(b[1].name))) {
  notices.push(`${pkg.name} ${pkg.version}\nLicense: ${pkg.license ?? "see license text"}`);
  const filenames: string[] = await fs.readdir(directory);
  const licenses = filenames.filter((name) => /^(license|copying|notice)(?:[._-].*)?$/i.test(name));
  if (!licenses.length) throw new Error(`Missing bundled dependency license text: ${pkg.name}`);
  for (const name of licenses) notices.push(await fs.readFile(join(directory, name), "utf8"));
  if (pkg.name === "zx") {
    // zx already bundles its dependencies; esbuild cannot discover their package licenses.
    notices.push(await fs.readFile(join(root, "licenses", `zx-${pkg.version}.txt`), "utf8"));
  }
}

await fs.writeFile(join(root, "dist", "THIRD_PARTY_NOTICES.txt"), notices.join("\n\n--------------------\n\n") + "\n");
await fs.chmod(output, 0o755);
console.log(chalk.green(`Built ${output}`));
