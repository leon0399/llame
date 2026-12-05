import assert from "node:assert/strict";
import test from "node:test";

import {
  compareToBaseline,
  findFeatureImports,
  findSdkLeaks,
} from "./check-sdk-entry.mjs";

const SRC = "apps/api/src";
const local = (resolved, ...types) => ({
  resolved: `${SRC}/${resolved}`,
  dependencyTypes: ["local", ...types],
});
const npm = (module) => ({
  resolved: `node_modules/${module}/index.js`,
  module,
  dependencyTypes: ["npm"],
});
const file = (source, ...dependencies) => ({
  source: `${SRC}/${source}`,
  dependencies,
});

test("a leak is the first reached file that imports db, Nest or Drizzle", () => {
  const graph = [
    file("sdk.ts", local("tools/types.ts", "type-only")),
    file(
      "tools/types.ts",
      local("db/schema/index.ts", "type-only"),
      local("jobs/registry.ts", "type-only"),
      npm("zod"),
    ),
    file("jobs/registry.ts", npm("@nestjs/common"), npm("drizzle-orm/pg-core")),
    // Behind a forbidden target: the same leak, so not listed again.
    file("db/schema/index.ts", npm("drizzle-orm")),
    // Not reachable from sdk.ts.
    file("elsewhere.ts", npm("@nestjs/common")),
  ];
  assert.deepEqual(findSdkLeaks(graph, `${SRC}/sdk.ts`), [
    `${SRC}/jobs/registry.ts -> @nestjs/common`,
    `${SRC}/jobs/registry.ts -> drizzle-orm`,
    `${SRC}/tools/types.ts -> ${SRC}/db/schema/index.ts`,
  ]);
});

test("a surface that reaches nothing forbidden has no leak", () => {
  const graph = [
    file("sdk.ts", local("features/feature.ts")),
    file("features/feature.ts", npm("zod")),
  ];
  assert.deepEqual(findSdkLeaks(graph, `${SRC}/sdk.ts`), []);
});

test("a feature file may not import a module sdk.ts re-exports a value from", () => {
  const graph = [
    file(
      "sdk.ts",
      local("tools/registry.ts"),
      local("tools/types.ts", "type-only"),
    ),
    file(
      "a/a.feature.ts",
      local("sdk.ts"),
      local("tools/registry.ts"),
      local("tools/types.ts", "type-only"),
    ),
    file("a/a.feature.test.ts", local("tools/registry.ts")),
    file("a/a.service.ts", local("tools/registry.ts")),
  ];
  assert.deepEqual(findFeatureImports(graph, `${SRC}/sdk.ts`), [
    `${SRC}/a/a.feature.ts -> ${SRC}/tools/registry.ts`,
  ]);
});

test("a new violation fails and a fixed entry fails", () => {
  assert.deepEqual(
    compareToBaseline(["a", "b"], ["a", "b"], "leaks", "x."),
    [],
  );
  assert.deepEqual(compareToBaseline(["a", "c"], ["a", "b"], "leaks", "x."), [
    "c: x. Never add it to known-sdk-entry.json (leaks).",
    "b: listed in known-sdk-entry.json (leaks) but no longer a violation. Remove the entry.",
  ]);
});
