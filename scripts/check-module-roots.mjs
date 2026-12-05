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
 * A tools cluster entry is exempt: `tools/X.ts` with a folder `tools/X/` is the
 * interface the tools cluster rules route every other tools file through
 * (`tools-root-file-enters-only-its-folder`), so it is designed, not private.
 *
 * The files that fail today are listed in `known-private-root-files.json`.
 * That list only shrinks: the check fails a new offender, and fails an entry
 * that is no longer an offender or no longer exists.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const baselineFile = path.join(
  repositoryRoot,
  "scripts/known-private-root-files.json",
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

/** `tools/X.ts` is a cluster entry when the folder `tools/X/` exists. */
const toolsEntry = new RegExp(`^${SRC}/tools/([^/.]+)\\.ts$`);

/** Root files of a module that no production file outside it imports. */
export function findPrivateRootFiles(modules, exemptEntries) {
  const clusterFolders = new Set(
    modules.flatMap(({ source }) => {
      const folder = new RegExp(`^${SRC}/tools/([^/]+)/`).exec(source);
      return folder ? [folder[1]] : [];
    }),
  );
  const outsideImported = new Set();
  for (const { source, dependencies } of modules) {
    if (!isProduction(source)) continue;
    // Only a file under src belongs to a module; an eval script whose path
    // repeats a module's name (evals/ranking) still imports from outside.
    const owner = source.startsWith(`${SRC}/`)
      ? source.split("/")[3]
      : undefined;
    for (const { resolved } of dependencies) {
      const target = rootFile.exec(resolved);
      if (target && target[1] !== owner) outsideImported.add(resolved);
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
        !clusterFolders.has(toolsEntry.exec(source)?.[1]) &&
        !outsideImported.has(source),
    )
    .sort();
}

/** Messages for each way the offender list departs from the baseline. */
export function compareToBaseline(offenders, baseline, exists) {
  const known = new Set(baseline);
  const current = new Set(offenders);
  const messages = [];
  for (const file of offenders) {
    if (known.has(file)) continue;
    messages.push(
      `${file}: no production code outside its module imports this root file. Move it into a subfolder of its module, or import it from outside. Never add it to known-private-root-files.json.`,
    );
  }
  for (const file of baseline) {
    if (current.has(file)) continue;
    messages.push(
      exists(file)
        ? `${file}: listed in known-private-root-files.json but no longer private. Remove the entry.`
        : `${file}: listed in known-private-root-files.json but the file is gone. Remove the entry.`,
    );
  }
  return messages;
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
  const baseline = JSON.parse(readFileSync(baselineFile, "utf8"));
  const messages = compareToBaseline(offenders, baseline, (file) =>
    existsSync(path.join(repositoryRoot, file)),
  );
  for (const message of messages) console.error(message);
  if (messages.length > 0) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
