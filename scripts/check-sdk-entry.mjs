/**
 * SDK entry ratchets for apps/api.
 *
 * `apps/api/src/sdk.ts` is the one file feature code imports the extension
 * surface through (docs/adr/2026-12-03-tools-register-through-an-internal-sdk.md).
 * Two rules keep it honest, each with a baseline that only shrinks:
 *
 * - `leaks`: the modules `sdk.ts` re-exports from must not import `src/db/`,
 *   `@nestjs/*`, or `drizzle-orm`. Only their own imports count; the walk does
 *   not follow the transitive closure. That closure is the type graph of
 *   `ToolContext` and reaches most of the app (about 400 file-level edges), so
 *   a file-level list would fail unrelated PRs that add a db-importing file in
 *   `runs/` or `chats/`, and would go stale on every file move. A direct import
 *   is what the SDK's own modules control. Each entry is `importer -> target`.
 *   The list is the backlog for L1, which narrows `ToolContext` and `Tool` and
 *   empties it. Way out: remove the import from the module, or move the type to
 *   a module that does not import them. Known blind spot: a leak that sits
 *   behind a module that is not itself listed stays unseen until L1.
 * - `featureImports`: a `*.feature.ts` imports the extension points and
 *   `defineFeature` through `sdk.ts`, never from the module that defines them.
 *   Way out: import the name from `sdk.ts`.
 *
 * The violations that exist today are listed in `known-sdk-entry.json`. A
 * list only shrinks: the check fails a new violation, and fails an entry that
 * is no longer a violation. Never add one. dependency-cruiser's `reachable`
 * rule names the endpoints but not the importing file, and cannot fail a
 * stale entry, so this script reads its JSON graph instead.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const baselineFile = path.join(repositoryRoot, "scripts/known-sdk-entry.json");
const SRC = "apps/api/src";
const ENTRY = `${SRC}/sdk.ts`;

const FEATURE_FILE = /\.feature\.ts$/;
const TEST_FILE = /\.(?:test|spec)\.ts$/;
// A package the SDK must not reach, by name; a local one by path.
const FORBIDDEN_PACKAGE = /^(@nestjs\/[^/]+|drizzle-orm)(?:\/|$)/;
const FORBIDDEN_FOLDER = `${SRC}/db/`;

const isNpm = (dependency) => dependency.dependencyTypes?.includes("npm");

/** The package, without its subpath, or the local path the rule forbids. */
function forbiddenTarget(dependency) {
  if (isNpm(dependency)) {
    return FORBIDDEN_PACKAGE.exec(dependency.module)?.[1] ?? null;
  }
  return dependency.resolved.startsWith(FORBIDDEN_FOLDER)
    ? dependency.resolved
    : null;
}

/**
 * `importer -> target` for each module `sdk.ts` imports (the sources of its
 * re-exports) that itself imports `src/db/`, `@nestjs/*` or `drizzle-orm`.
 * `sdk.ts` own imports count too.
 */
export function findSdkLeaks(modules, entry = ENTRY) {
  const byPath = new Map(modules.map((module) => [module.source, module]));
  const sources = new Set([entry]);
  for (const dependency of byPath.get(entry)?.dependencies ?? []) {
    if (!isNpm(dependency)) sources.add(dependency.resolved);
  }
  const leaks = new Set();
  for (const source of sources) {
    for (const dependency of byPath.get(source)?.dependencies ?? []) {
      const target = forbiddenTarget(dependency);
      if (target !== null) leaks.add(`${source} -> ${target}`);
    }
  }
  return [...leaks].sort();
}

/**
 * `importer -> source` for every feature file that imports a module `sdk.ts`
 * re-exports a value from. Both are production files: a test or a fixture
 * under `src/testing` is a feature file too, and a fixture that imports the
 * module directly is a violation like any other.
 */
export function findFeatureImports(modules, entry = ENTRY) {
  const sdk = modules.find((module) => module.source === entry);
  const valueSources = new Set(
    (sdk?.dependencies ?? [])
      .filter(
        (dependency) =>
          !isNpm(dependency) &&
          !dependency.dependencyTypes.includes("type-only"),
      )
      .map((dependency) => dependency.resolved),
  );
  const violations = new Set();
  for (const { source, dependencies } of modules) {
    if (!FEATURE_FILE.test(source) || TEST_FILE.test(source)) continue;
    for (const { resolved } of dependencies) {
      if (valueSources.has(resolved))
        violations.add(`${source} -> ${resolved}`);
    }
  }
  return [...violations].sort();
}

/** Messages for each way a violation list departs from its baseline. */
export function compareToBaseline(found, baseline, key, advice) {
  const known = new Set(baseline);
  const current = new Set(found);
  const messages = [];
  for (const entry of found) {
    if (known.has(entry)) continue;
    messages.push(
      `${entry}: ${advice} Never add it to known-sdk-entry.json (${key}).`,
    );
  }
  for (const entry of baseline) {
    if (current.has(entry)) continue;
    messages.push(
      `${entry}: listed in known-sdk-entry.json (${key}) but no longer a violation. Remove the entry.`,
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
  const modules = cruise();
  const baseline = JSON.parse(readFileSync(baselineFile, "utf8"));
  const messages = [
    ...compareToBaseline(
      findSdkLeaks(modules),
      baseline.leaks,
      "leaks",
      "a module src/sdk.ts re-exports from imports src/db/, Nest or Drizzle. Move the type out of that module.",
    ),
    ...compareToBaseline(
      findFeatureImports(modules),
      baseline.featureImports,
      "featureImports",
      "a feature file imports an SDK name from its defining module. Import it from src/sdk.ts.",
    ),
  ];
  for (const message of messages) console.error(message);
  if (messages.length > 0) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
