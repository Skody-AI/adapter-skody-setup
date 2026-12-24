import { readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { templateNames } from "../src/templates.ts";

const source = process.argv[2];
const check = process.argv[3] === "--check";
if (!source || (process.argv.length !== 3 && !(process.argv.length === 4 && check))) {
  throw new Error("Usage: npm run sync-templates -- /path/to/canonical [--check]");
}
for (const name of templateNames) {
  const content = await readFile(join(resolve(source), "runner/deploy", name));
  const target = new URL(`../templates/${name}`, import.meta.url);
  if (check) {
    if (!(await readFile(target)).equals(content)) {
      throw new Error(
        `Template ${name} differs from canonical. Run sync-templates without --check and review the change.`
      );
    }
  } else {
    await writeFile(target, content);
  }
}
console.log(
  check
    ? "Deployment templates match canonical."
    : "Updated deployment templates from canonical. Review the diff before building a release."
);
