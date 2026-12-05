import assert from "node:assert/strict";
import test from "node:test";

import { findPrivateRootFiles, scriptEntries } from "./check-module-roots.mjs";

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

test("inside tools, a root file another cluster imports is interface", () => {
  const graph = [
    module("tools/wait.ts"),
    module("tools/tools.feature.ts", "tools/wait.ts", "tools/bash.ts"),
    module("tools/bash-result.ts"),
    module("tools/bash.ts", "tools/bash-result.ts"),
    module("tools/ssh/ssh-bash.ts", "tools/bash-result.ts"),
    module("tools/grep.ts", "tools/grep/page.ts"),
    module("tools/grep/page.ts"),
    module("tools/search.ts"),
    module("tools/search.test.ts", "tools/search.ts"),
    module("tools/native-files.ts"),
    module("tools/native-files/walk.ts", "tools/native-files.ts"),
  ];
  assert.deepEqual(findPrivateRootFiles(graph, new Set()), [
    `${SRC}/tools/grep.ts`,
    `${SRC}/tools/native-files.ts`,
    `${SRC}/tools/search.ts`,
  ]);
});

test("a tools cluster never collides with a module of the same name", () => {
  const graph = [
    module("ssh/ssh-script.ts"),
    module("tools/ssh/ssh-bash.ts", "ssh/ssh-script.ts"),
  ];
  assert.deepEqual(findPrivateRootFiles(graph, new Set()), []);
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
