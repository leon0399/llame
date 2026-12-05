import assert from "node:assert/strict";
import test from "node:test";

import {
  compareToBaseline,
  findPrivateRootFiles,
  scriptEntries,
} from "./check-module-roots.mjs";

const SRC = "apps/api/src";
const module = (source, ...imports) => ({
  source: `${SRC}/${source}`,
  dependencies: imports.map((resolved) => ({ resolved: `${SRC}/${resolved}` })),
});

test("a root file imported only inside its module, tests included, is private", () => {
  const graph = [
    module("a/entry.ts", "a/helper.ts", "a/deep/x.ts"),
    module("a/helper.ts"),
    module("a/deep/x.ts"),
    module("a/own-test-only.ts"),
    module("a/own-test-only.test.ts", "a/own-test-only.ts"),
    module("b/other.ts", "a/entry.ts"),
    module("main.ts", "b/other.ts"),
  ];
  assert.deepEqual(findPrivateRootFiles(graph, new Set()), [
    `${SRC}/a/helper.ts`,
    `${SRC}/a/own-test-only.ts`,
  ]);
});

test("another module's test or src/testing counts as an outside importer", () => {
  const graph = [
    module("a/used-by-b-test.ts"),
    module("a/used-by-support.ts"),
    module("b/b.integration.test.ts", "a/used-by-b-test.ts"),
    module("testing/support.ts", "a/used-by-support.ts"),
  ];
  assert.deepEqual(findPrivateRootFiles(graph, new Set()), []);
});

test("a src root file counts as an outside importer", () => {
  const graph = [module("main.ts", "a/entry.ts"), module("a/entry.ts")];
  assert.deepEqual(findPrivateRootFiles(graph, new Set()), []);
});

test("an eval script counts as an outside importer, even under a module's name", () => {
  const graph = [
    {
      source: "apps/api/evals/ranking/eval.ts",
      dependencies: [{ resolved: `${SRC}/ranking/fixtures.ts` }],
    },
    module("ranking/fixtures.ts"),
  ];
  assert.deepEqual(findPrivateRootFiles(graph, new Set()), []);
});

test("exempts wiring, entries, and files a script runs", () => {
  const graph = [
    module("a/a.module.ts"),
    module("a/a.controller.ts"),
    module("a/a.feature.ts"),
    module("a/cli.ts"),
    module("a/tool.cli.ts"),
    module("a/run.ts"),
    module("a/lone.ts"),
  ];
  assert.deepEqual(findPrivateRootFiles(graph, new Set([`${SRC}/a/run.ts`])), [
    `${SRC}/a/lone.ts`,
  ]);
});

test("reads src and dist paths from scripts", () => {
  assert.deepEqual(
    [
      ...scriptEntries({
        a: "npx tsx src/chats/job.cli.ts run",
        b: "node dist/instance-config/check.contract.js",
        c: "vitest run",
      }),
    ],
    [`${SRC}/chats/job.cli.ts`, `${SRC}/instance-config/check.contract.ts`],
  );
});

test("fails a new offender, a fixed entry, and a deleted entry", () => {
  const messages = compareToBaseline(
    ["new.ts", "kept.ts"],
    ["kept.ts", "fixed.ts", "gone.ts"],
    (file) => file !== "gone.ts",
  );
  assert.equal(messages.length, 3);
  assert.match(messages[0], /^new\.ts: .*subfolder.*Never add it/);
  assert.match(messages[1], /^fixed\.ts: .*no longer private/);
  assert.match(messages[2], /^gone\.ts: .*file is gone/);
});
