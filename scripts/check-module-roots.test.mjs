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

test("a root file imported only inside its module or by tests is private", () => {
  const graph = [
    module("a/entry.ts", "a/helper.ts", "a/deep/x.ts"),
    module("a/helper.ts"),
    module("a/deep/x.ts"),
    module("a/used-by-test.ts"),
    module("a/used-by-test.test.ts", "a/used-by-test.ts"),
    module("b/other.ts", "a/entry.ts"),
    module("testing/support.ts", "a/used-by-test.ts"),
    module("main.ts", "b/other.ts"),
  ];
  assert.deepEqual(findPrivateRootFiles(graph, new Set()), [
    `${SRC}/a/helper.ts`,
    `${SRC}/a/used-by-test.ts`,
  ]);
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

test("exempts a tools cluster entry that has its folder, not a lone tool file", () => {
  const graph = [
    module("tools/grep.ts", "tools/grep/page.ts"),
    module("tools/grep/page.ts"),
    module("tools/wait.ts"),
    module("a/wait.ts"),
    module("a/wait/x.ts"),
  ];
  assert.deepEqual(findPrivateRootFiles(graph, new Set()), [
    `${SRC}/a/wait.ts`,
    `${SRC}/tools/wait.ts`,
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
