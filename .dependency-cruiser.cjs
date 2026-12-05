// @ts-check
// Module boundaries for apps/api. Each directory under apps/api/src is a
// module: the files at its root are its interface, and its subfolders are
// private. See apps/api/AGENTS.md, "Module boundaries".

const { readdirSync, readFileSync } = require("node:fs");

const SRC = "apps/api/src";

// Subfolders that are part of a module's interface by design: the Drizzle
// schema, HTTP DTOs, and generated protocol modules.
const PUBLIC_SUBFOLDERS = ["db/schema", "[^/]+/dto", "queue/generated"];

// Subfolders that other modules still import directly. This list only
// shrinks: remove an entry when its last outside importer is gone, and never
// add one. A new subfolder is private from its first commit.
const KNOWN_DEEP_IMPORT_TARGETS = [];

// Subfolders of apps/api/src/tools that other tools files still enter
// directly. Inside tools/, a root file tools/X.ts enters only tools/X/, and a
// subfolder never enters another subfolder; a file enters a cluster through
// its root entry tools/<cluster>.ts. This list only shrinks: remove an entry
// when its last violator is gone, and never add one. A new cluster is private
// from its first commit.
const KNOWN_INNER_DEEP_IMPORT_TARGETS = [
  // permissions stays: tools-internal admission API (runner, native-files, tool folders).
  "permissions",
  "artifacts",
  "web-search",
];

// Modules whose production code imports no other module. Add a module here
// once its last outward import is gone. Their tests may still cross modules.
const LEAF_MODULES = ["common", "db", "import-markers", "retrieval"];

// Files that must work only through the Tool contract and the feature
// registry, never a specific tool: deleting a tool's code and its line in
// src/features.ts should leave them compiling.
const CORE_FILES = [
  `^${SRC}/tools/(?:runner|turn-tool-catalog|attempt-tool-additions|registry|model-text|tool-intent)\\.ts$`,
  `^${SRC}/tools/runner/admitted-tool-execution\\.ts$`,
  `^${SRC}/tools/permissions/`,
  `^${SRC}/runs/`,
];

// Code that belongs to one specific tool, or to a module that extends one: its
// entry, its helpers, its folder.
const TOOL_CODE = [
  `^${SRC}/tools/(?:bash|ssh|grep|workspace|chat-read|search-conversations|machine-files|web-search|native-files|stop|wait)(?:[-./]|$)`,
  `^${SRC}/knowledge/search/knowledge-tools[-./]`,
  `^${SRC}/web/`,
];

// The core -> tool imports that exist today, by importing file. This list
// only shrinks: remove an edge when it is gone, and never add one. Move what
// the core needs into the Tool contract instead.
const KNOWN_CORE_TOOL_EDGES = {
  "runs/execution/tool-termination.ts": [
    "tools/bash-limits.ts",
    "tools/bash-target.ts",
  ],
};

const escapePath = (file) => file.replaceAll(".", String.raw`\.`);
const edgeOwners = Object.keys(KNOWN_CORE_TOOL_EDGES);
const knownEdgeRules = edgeOwners.map((file) => ({
  name: "core-imports-no-tool",
  comment:
    "Core code works through the Tool contract and the feature registry. This file's remaining tool imports are listed in KNOWN_CORE_TOOL_EDGES; never add one.",
  severity: "error",
  from: { path: `^${SRC}/${escapePath(file)}$` },
  to: {
    path: TOOL_CODE,
    pathNot: KNOWN_CORE_TOOL_EDGES[file].map(
      (target) => `^${SRC}/${escapePath(target)}$`,
    ),
  },
}));

// The modules `src/sdk.ts` re-exports from, read from its `from '...'`
// specifiers so the list cannot drift. `sdkValueSources` are those with at least
// one value re-export; a module re-exported only as types is not one.
const sdkStatements = [
  ...readFileSync(`${SRC}/sdk.ts`, "utf8").matchAll(
    /^export\s+(type\s+)?\{[^}]*\}\s+from\s+'\.\/([^']+)';/gm,
  ),
].map(([, typeOnly, specifier]) => ({
  typeOnly: Boolean(typeOnly),
  specifier,
}));
const sdkPathPattern = (specifier) =>
  `^${SRC}/${specifier.replaceAll(".", String.raw`\.`)}(?:\\.ts|/index\\.ts)$`;
const sdkSources = [
  ...new Set(sdkStatements.map(({ specifier }) => sdkPathPattern(specifier))),
];
const sdkValueSources = [
  ...new Set(
    sdkStatements
      .filter(({ typeOnly }) => !typeOnly)
      .map(({ specifier }) => sdkPathPattern(specifier)),
  ),
];
const SDK_ENTRY = `^${SRC}/sdk\\.ts$`;
const INFRASTRUCTURE = [
  `^${SRC}/db/`,
  // An npm module resolves to its path under node_modules.
  String.raw`(?:^|/)node_modules/(?:@nestjs/[^/]+|drizzle-orm)(?:/|$)`,
];

// Test importers: tests and test support may reach any module's internals.
// Production imports alone decide which files are a module's interface, so a
// test never keeps a file at a module root or stops it moving into a subfolder.
const TEST_IMPORTERS = [
  String.raw`\.test\.ts$`,
  String.raw`\.integration\.test\.ts$`,
  String.raw`\.spec\.ts$`,
  `^${SRC}/testing/`,
];

// A root file no other module imports belongs in a subfolder; production
// imports alone decide interface. dependency-cruiser's dependent count cannot
// back-reference the subject's own module, so one rule is generated per module
// and per tools cluster from the directory listing.
//
// Exempt by name: wiring, HTTP surface, capability registration, and CLIs.
// Also exempt: process entries and files a package.json script runs by path,
// where `node dist/X.js` runs `src/X.ts`.
const regexEscape = (text) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
const EXEMPT_ROOT_NAMES = [
  String.raw`\.(?:module|controller|feature)\.ts$`,
  String.raw`(?:^|[./])cli\.ts$`,
];
const TEST_FILES = [String.raw`\.(?:test|spec)\.ts$`, String.raw`\.d\.ts$`];
const scriptEntries = [
  ...new Set(
    Object.values(
      JSON.parse(readFileSync("apps/api/package.json", "utf8")).scripts,
    ).flatMap((command) =>
      [...command.matchAll(/\b(?:src|dist)\/([\w./-]+?)\.(?:m?ts|js)\b/g)].map(
        ([, file]) => `^${SRC}/${regexEscape(file)}\\.ts$`,
      ),
    ),
  ),
];
// A tools cluster is the part of a root file name before the first dot,
// matching the `[^/.]+` of the tools boundary rules.
const toolsClusters = [
  ...new Set(
    readdirSync(`${SRC}/tools`, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => entry.name.split(".")[0]),
  ),
];
const moduleNames = readdirSync(SRC, { withFileTypes: true })
  .filter(
    (entry) =>
      entry.isDirectory() && entry.name !== "testing" && entry.name !== "tools",
  )
  .map((entry) => entry.name);
const moduleRootRule = (name, rootFiles, own) => ({
  name: "module-root-is-interface",
  comment: `${name}: a root file no other module imports belongs in a subfolder; production imports alone decide interface. Move it into a subfolder, or import it from another module. Tests and src/testing do not count. Exempt by name: *.module.ts, *.controller.ts, *.feature.ts, cli files, and files a package.json script runs.`,
  severity: "error",
  module: {
    path: rootFiles,
    pathNot: [...TEST_FILES, ...EXEMPT_ROOT_NAMES, ...scriptEntries],
    numberOfDependentsLessThan: 1,
  },
  from: {
    path: `^apps/api/(?:src|evals)/`,
    pathNot: [...TEST_FILES, `^${SRC}/testing/`, own],
  },
});
const moduleRootRules = [
  ...moduleNames.map((name) =>
    moduleRootRule(
      name,
      `^${SRC}/${regexEscape(name)}/[^/]+\\.ts$`,
      `^${SRC}/${regexEscape(name)}/`,
    ),
  ),
  ...toolsClusters.map((name) =>
    moduleRootRule(
      `tools:${name}`,
      `^${SRC}/tools/${regexEscape(name)}(?:\\.[^/]*)?\\.ts$`,
      `^${SRC}/tools/${regexEscape(name)}(?:\\.[^/]*$|/)`,
    ),
  ),
];

const group = (names) => `(?:${names.join("|")})`;
const subfolder = `^${SRC}/[^/]+/[^/]+/`;
const toolsSubfolder = `^${SRC}/tools/[^/]+/`;
const innerImportable = `^${SRC}/tools/${group(KNOWN_INNER_DEEP_IMPORT_TARGETS)}/`;
const importable = `^${SRC}/${group([...PUBLIC_SUBFOLDERS, ...KNOWN_DEEP_IMPORT_TARGETS])}/`;

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "subfolders-are-private",
      comment:
        "Production code imports another module through a file at its root. Its subfolders are private. Tests and src/testing are exempt: production imports alone decide a module's interface.",
      severity: "error",
      from: { path: `^${SRC}/([^/]+)/`, pathNot: TEST_IMPORTERS },
      to: { path: subfolder, pathNot: [`^${SRC}/$1/`, importable] },
    },
    {
      name: "subfolders-are-private-from-root",
      comment:
        "Root files import a module through a file at its root. Its subfolders are private. Tests are exempt: production imports alone decide a module's interface.",
      severity: "error",
      from: { path: `^${SRC}/[^/]+$`, pathNot: TEST_IMPORTERS },
      to: { path: subfolder, pathNot: importable },
    },
    {
      name: "tools-root-file-enters-only-its-folder",
      comment:
        "A tools root file tools/X.ts enters only tools/X/. Import another cluster through its root entry tools/<cluster>.ts. Tests are exempt: production imports alone decide a module's interface.",
      severity: "error",
      from: {
        path: String.raw`^${SRC}/tools/([^/.]+)\.[^/]*$`,
        pathNot: TEST_IMPORTERS,
      },
      to: {
        path: toolsSubfolder,
        pathNot: [`^${SRC}/tools/$1/`, innerImportable],
      },
    },
    {
      name: "tools-subfolder-enters-no-other-subfolder",
      comment:
        "A tools subfolder imports another cluster through its root entry tools/<cluster>.ts, never its folder. Tests are exempt: production imports alone decide a module's interface.",
      severity: "error",
      from: { path: `^${SRC}/tools/([^/]+)/`, pathNot: TEST_IMPORTERS },
      to: {
        path: toolsSubfolder,
        pathNot: [`^${SRC}/tools/$1/`, innerImportable],
      },
    },
    {
      name: "leaf-modules-import-no-module",
      comment:
        "This module is a leaf of the import graph. Move the shared code down into it, or depend on it from the other side.",
      severity: "error",
      from: {
        path: `^${SRC}/(${LEAF_MODULES.join("|")})/`,
        pathNot: String.raw`\.test\.ts$`,
      },
      to: { path: `^${SRC}/[^/]+/`, pathNot: `^${SRC}/$1/` },
    },
    {
      name: "core-imports-no-tool",
      comment:
        "Core code works through the Tool contract and the feature registry. Add the field it needs to Tool instead of importing a specific tool.",
      severity: "error",
      from: {
        path: CORE_FILES,
        pathNot: [
          String.raw`\.test\.ts$`,
          ...edgeOwners.map((file) => `^${SRC}/${escapePath(file)}$`),
        ],
      },
      to: { path: TOOL_CODE },
    },
    ...knownEdgeRules,
    {
      name: "features-import-nothing-specific",
      comment:
        "features/ is a generic plugin SDK: it imports platform and leaf modules only, never the tool runtime or a capability module. A tool owns its own extension points.",
      severity: "error",
      from: { path: `^${SRC}/features/`, pathNot: String.raw`\.test\.ts$` },
      to: {
        path: `^${SRC}/[^/]+`,
        pathNot: [`^${SRC}/features/`, `^${SRC}/${group(LEAF_MODULES)}/`],
      },
    },
    {
      name: "instance-config-reaches-no-web-adapter",
      comment:
        "Loading the configuration must not load the web adapter implementations: the platform does not depend on a capability's code. Read the adapter point and its settings through web/web-adapters.ts. The discourse hosts list is data with no imports.",
      severity: "error",
      from: {
        path: `^${SRC}/instance-config/`,
        // A build contract, not configuration loading: it installs every
        // built-in feature through src/features.ts.
        pathNot: [
          String.raw`\.test\.ts$`,
          `^${SRC}/instance-config/prompt-built-runtime\\.contract\\.ts$`,
        ],
      },
      to: {
        path: `^${SRC}/web/adapters/[^/]+/`,
        pathNot: `^${SRC}/web/adapters/discourse/hosts\\.ts$`,
        reachable: true,
      },
    },
    {
      name: "built-in-features-entry-layer-only",
      comment:
        "src/features.ts lists every capability module's feature, so only a process entry, test support, or a test imports it.",
      severity: "error",
      from: {
        path: `^${SRC}/`,
        pathNot: [
          `^${SRC}/(?:main|worker|generate-openapi)\\.ts$`,
          `^${SRC}/instance-config/prompt-built-runtime\\.contract\\.ts$`,
          `^${SRC}/features\\.ts$`,
          `^${SRC}/[^/]+/operations/cli\\.ts$`,
          `^${SRC}/testing/`,
          String.raw`\.test\.ts$`,
        ],
      },
      to: { path: `^${SRC}/features\\.ts$` },
    },
    {
      name: "sdk-sources-reach-no-infrastructure",
      comment:
        "A module src/sdk.ts re-exports from must not import src/db/, @nestjs/* or drizzle-orm: the SDK surface reaches no infrastructure. Only the module's own imports are checked, not their transitive closure. Move the type to a module that does not import them. See the three commented exceptions on tools/types.ts below; no other exception may be added.",
      severity: "error",
      from: {
        path: [...sdkSources, SDK_ENTRY],
        pathNot: `^${SRC}/tools/types\\.ts$`,
      },
      to: { path: INFRASTRUCTURE },
    },
    {
      name: "sdk-sources-reach-no-infrastructure",
      comment:
        "tools/types.ts has exactly three commented exceptions; any other db/, Nest or Drizzle import from it fails. No other exception may be added.",
      severity: "error",
      from: { path: `^${SRC}/tools/types\\.ts$` },
      to: {
        path: INFRASTRUCTURE,
        pathNot: [
          // Reason: ChatDeliverySettings, JsonSchemaDocument and
          // PermissionDecision are persisted shapes that live in leaf
          // db/schema. Way out: L1 defines the plugin-facing context and
          // types (.agents/notes sdk-public-surface.md); remove this then.
          // No other exception may be added.
          `^${SRC}/db/schema/index\\.ts$`,
          // Reason: PermissionMode lives in leaf db/schema. Way out: L1
          // defines the plugin-facing context and types; remove this then.
          // No other exception may be added.
          `^${SRC}/db/schema/permission-mode\\.ts$`,
          // Reason: ToolContext hands built-in tools an owner-bound drizzle
          // runner. Way out: L1 gives contributed tools a context without
          // database access; remove this then. No other exception may be
          // added.
          `^${SRC}/db/tenant-db\\.service\\.ts$`,
        ],
      },
    },
    {
      name: "features-import-through-sdk",
      comment:
        "A *.feature.ts imports SDK names through src/sdk.ts, never from the module that defines them.",
      severity: "error",
      from: {
        path: String.raw`\.feature\.ts$`,
        pathNot: String.raw`\.test\.ts$`,
      },
      to: { path: sdkValueSources },
    },
    {
      name: "no-runtime-circular",
      comment:
        "A runtime import cycle makes module load order matter: whichever file loads first sees the other half-initialized. Move the shared piece into a file both import, or pass the call in as a parameter. Type-only edges are ignored: they are erased at compile time, so they cannot affect load order, and the project has many type-only cycles that are harmless.",
      severity: "error",
      from: { pathNot: String.raw`\.test\.ts$` },
      to: {
        circular: true,
        viaOnly: { dependencyTypesNot: ["type-only"] },
      },
    },
    ...moduleRootRules,
    {
      name: "production-imports-no-test-support",
      comment:
        "Test support lives in src/testing and is imported only by tests, so it stays out of the production build.",
      severity: "error",
      from: {
        path: `^${SRC}/`,
        pathNot: [`^${SRC}/testing/`, String.raw`\.test\.ts$`],
      },
      to: { path: `^${SRC}/testing/` },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsConfig: { fileName: "apps/api/tsconfig.json" },
    // Type-only imports couple modules too, so they count.
    tsPreCompilationDeps: true,
  },
};
