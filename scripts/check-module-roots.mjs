/**
 * Module root checker for apps/api.
 *
 * Each directory under apps/api/src is a module: the files at its root are its
 * interface, and its subfolders are private (apps/api/AGENTS.md, "Module
 * boundaries"). A root file that no production code outside its module imports
 * is not interface, so it belongs in a subfolder. dependency-cruiser's
 * dependent-count rules cannot say "outside this module", so this script reads
 * its JSON graph instead.
 *
 * Inside `tools/`, each cluster counts as a module, matching the boundary
 * rules: `tools/X.ts` and `tools/X/**` form cluster `X`, so a tools root file
 * that only its own cluster imports is private, and one that another cluster
 * imports is interface.
 *
 * A private root file fails the check.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const SRC = "apps/api/src";

// Exempt by name: wiring, HTTP surface, and capability registration.
const EXEMPT_NAME = /\.(?:module|controller|feature)\.ts$|(?:^|[./])cli\.ts$/;
const TEST_FILE = /\.(?:test|spec)\.ts$|\.d\.ts$/;

/** `apps/api/src/<module>/<file>.ts` is a module root file. */
const rootFile = new RegExp(`^${SRC}/(?!testing/)([^/]+)/[^/]+\\.ts$`);

const isProduction = (source) =>
  !TEST_FILE.test(source) && !source.startsWith(`${SRC}/testing/`);

/**
 * Process entries and files a package.json script runs by path.
 * `node dist/X.js` runs `src/X.ts`.
 */
export function scriptEntries(scripts) {
  const entries = new Set();
  for (const command of Object.values(scripts)) {
    for (const [, file] of command.matchAll(
      /\b(?:src|dist)\/([\w./-]+?)\.(?:m?ts|js)\b/g,
    )) {
      entries.add(`${SRC}/${file}.ts`);
    }
  }
  return entries;
}

/**
 * The module of a file under src. Inside `tools/` it is the cluster, named as
 * the dependency-cruiser tools rules name it: the part of `tools/X.ts` before
 * the first dot, or the folder of `tools/X/**`, prefixed `tools:` so a cluster
 * never collides with a module of the same name.
 */
function ownerOf(source) {
  if (!source.startsWith(`${SRC}/`)) return undefined;
  const [module, entry, ...rest] = source.slice(SRC.length + 1).split("/");
  if (module !== "tools") return module;
  return `tools:${rest.length > 0 ? entry : entry.split(".")[0]}`;
}

/** Root files of a module that no production file outside it imports. */
export function findPrivateRootFiles(modules, exemptEntries) {
  const outsideImported = new Set();
  for (const { source, dependencies } of modules) {
    if (!isProduction(source)) continue;
    // Only a file under src belongs to a module; an eval script whose path
    // repeats a module's name (evals/ranking) still imports from outside.
    const owner = ownerOf(source);
    for (const { resolved } of dependencies) {
      if (rootFile.test(resolved) && ownerOf(resolved) !== owner) {
        outsideImported.add(resolved);
      }
    }
  }
  return modules
    .map(({ source }) => source)
    .filter(
      (source) =>
        rootFile.test(source) &&
        isProduction(source) &&
        !EXEMPT_NAME.test(source) &&
        !exemptEntries.has(source) &&
        !outsideImported.has(source),
    )
    .sort();
}

function cruise() {
  const result = spawnSync(
    "pnpm",
    [
      "exec",
      "depcruise",
      SRC,
      "apps/api/evals",
      "--config",
      ".dependency-cruiser.cjs",
      "--output-type",
      "json",
    ],
    { cwd: repositoryRoot, encoding: "utf8", maxBuffer: 1 << 30 },
  );
  // A boundary violation exits nonzero but still prints the graph.
  if (!result.stdout.startsWith("{")) {
    throw new Error(`depcruise failed: ${result.stderr}`);
  }
  return JSON.parse(result.stdout).modules;
}

function main() {
  const { scripts } = JSON.parse(
    readFileSync(path.join(repositoryRoot, "apps/api/package.json"), "utf8"),
  );
  const offenders = findPrivateRootFiles(cruise(), scriptEntries(scripts));
  for (const file of offenders) {
    console.error(
      `${file}: no production code outside its module imports this root file. Move it into a subfolder of its module, or import it from outside.`,
    );
  }
  if (offenders.length > 0) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
