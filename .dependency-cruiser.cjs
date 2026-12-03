// @ts-check
// Module boundaries for apps/api. Each directory under apps/api/src is a
// module: the files at its root are its interface, and its subfolders are
// private. See apps/api/AGENTS.md, "Module boundaries".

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
  "web-read",
  "web-search",
];

// Modules whose production code imports no other module. Add a module here
// once its last outward import is gone. Their tests may still cross modules.
const LEAF_MODULES = ["common", "db", "import-markers", "prompts"];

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
        "Import another module through a file at its root. Its subfolders are private.",
      severity: "error",
      from: { path: `^${SRC}/([^/]+)/` },
      to: { path: subfolder, pathNot: [`^${SRC}/$1/`, importable] },
    },
    {
      name: "subfolders-are-private-from-root",
      comment:
        "Root files import a module through a file at its root. Its subfolders are private.",
      severity: "error",
      from: { path: `^${SRC}/[^/]+$` },
      to: { path: subfolder, pathNot: importable },
    },
    {
      name: "tools-root-file-enters-only-its-folder",
      comment:
        "A tools root file tools/X.ts enters only tools/X/. Import another cluster through its root entry tools/<cluster>.ts.",
      severity: "error",
      from: { path: String.raw`^${SRC}/tools/([^/.]+)\.[^/]*$` },
      to: {
        path: toolsSubfolder,
        pathNot: [`^${SRC}/tools/$1/`, innerImportable],
      },
    },
    {
      name: "tools-subfolder-enters-no-other-subfolder",
      comment:
        "A tools subfolder imports another cluster through its root entry tools/<cluster>.ts, never its folder.",
      severity: "error",
      from: { path: `^${SRC}/tools/([^/]+)/` },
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
      name: "features-import-only-tool-types",
      comment:
        "features/ sits at the bottom of the capability layer: it imports platform and leaf modules and the Tool type, never a capability module.",
      severity: "error",
      from: { path: `^${SRC}/features/`, pathNot: String.raw`\.test\.ts$` },
      to: {
        path: `^${SRC}/[^/]+`,
        pathNot: [
          `^${SRC}/features/`,
          `^${SRC}/tools/types\\.ts$`,
          `^${SRC}/${group(LEAF_MODULES)}/`,
        ],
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
          `^${SRC}/features\\.ts$`,
          `^${SRC}/[^/]+/operations/cli\\.ts$`,
          `^${SRC}/testing/`,
          String.raw`\.test\.ts$`,
        ],
      },
      to: { path: `^${SRC}/features\\.ts$` },
    },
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
