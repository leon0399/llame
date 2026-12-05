import path from 'node:path';

import swc from 'unplugin-swc';
import type { TestProjectConfiguration } from 'vitest/config';
import { defineConfig } from 'vitest/config';

const qualityExcludes = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/*.stories.tsx',
  '**/__mocks__/**',
  '**/testing/**',
  '**/db/migrations/**',
  '**/lib/api/generated/**',
  '**/vendor/**',
  '**/eval/**',
];

// @workspace/config-interpolation normally resolves to built ./dist; the integration
// project runs outside turbo on fresh checkouts, so compile it from source
// here instead.
const pkgSrc = (name: string) =>
  path.resolve(import.meta.dirname, '../../packages', name, 'src', 'index.ts');

// Stryker sets this in the worker it runs vitest inside; its own vitest runner
// reads the same variable. Under mutation testing the integration project must
// not load: its globalSetup provisions Postgres through Testcontainers, and
// Stryker's sandbox does not include the repo-root `docker/postgres/initdb/*.sql`
// those containers mount, so the runner crashes before evaluating one mutant.
// Stryker's vitest runner exposes only `dir`, `related`, and `configFile` — it
// has no project selector — so the selection has to happen here.
const underStryker = process.env.STRYKER_MUTATOR_WORKER !== undefined;

// Whether the integration project uses a database the caller provisioned
// instead of a Testcontainers cluster. Read here from the same variable its
// global setup branches on, and before setup runs, so config and provisioning
// cannot disagree: only the self-provisioned path clones one database per
// worker, and only that path may run files in parallel.
const externalTestDatabase = process.env.TEST_DATABASE_URL !== undefined;

// Every test file installs the built-in features its process entry would, so
// no test silently runs without tools.
const installBuiltInFeatures = './src/testing/install-built-in-features.ts';

const unitTest = {
  name: 'unit',
  setupFiles: [installBuiltInFeatures],
  include: ['src/**/*.test.ts'],
  exclude: [
    'src/**/*.integration.test.ts',
    // Self-provisioned PostgreSQL query fixtures run outside ordinary units.
    'src/chats/chat-deliveries.query.unit.test.ts',
    'src/chats/chat-read.query.unit.test.ts',
    // Runs its own migrated PostgreSQL Testcontainer; only Stryker's mutation
    // Vitest config includes it, not the ordinary unit project.
    'src/runs/persistence/native-receipts-repository.test.ts',
    'src/runs/run-enqueue.query.unit.test.ts',
    // The upgrade regressions also run in the integration project for coverage.
    'src/db/migration-ledger-upgrade.query.unit.test.ts',
    'src/db/drizzle-data.query.unit.test.ts',
    'src/chats/recency-digest-upgrade/recency-digest-upgrade.query.unit.test.ts',
    // This test reads the developer's local MCP configuration. Exclude it from
    // Stryker because it fails when that configuration references an unset
    // secret; a developer's personal config is not a mutation signal.
    ...(underStryker ? ['src/mcp/mcp-runtime.module.test.ts'] : []),
  ],
  // Raised only under Stryker: instrumentation puts a counter on every
  // statement, so knowledge-filesystem's aggregate-search byte-budget test
  // (which walks a tree) needs 30s+ where it normally takes well under a
  // second. Leaving it raised for ordinary runs would mask a genuinely hung
  // unit test.
  testTimeout: underStryker ? 180_000 : undefined,
  hookTimeout: underStryker ? 180_000 : undefined,
};

const unitProject = {
  extends: true,
  test: unitTest,
} satisfies TestProjectConfiguration;

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@workspace\/runtime-safety$/,
        replacement: pkgSrc('runtime-safety'),
      },
      {
        find: /^@workspace\/config-interpolation$/,
        replacement: pkgSrc('config-interpolation'),
      },
      {
        find: /^@workspace\/native-file-tools$/,
        replacement: pkgSrc('native-file-tools'),
      },
      {
        find: /^@workspace\/mcp-workspace$/,
        replacement: pkgSrc('mcp-workspace'),
      },
      {
        find: /^@workspace\/machine-protocol$/,
        replacement: pkgSrc('machine-protocol'),
      },
    ],
  },
  // NestJS DI resolves constructor parameters from reflect-metadata's
  // design:paramtypes. Vitest's default esbuild transform does not emit
  // decorator metadata, so without this plugin Test.createTestingModule
  // resolves every provider as undefined — silently. unplugin-swc reads
  // tsconfig.json (emitDecoratorMetadata: true) and emits it.
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    coverage: {
      provider: 'v8',
      // Write the report even when a test fails: the metric targets in
      // docs/development/code-quality-targets.md need a number from every run, and a
      // single unrelated failure otherwise yields none at all.
      reportOnFailure: true,
      reporter: ['text-summary', 'json'],
      reportsDirectory: './coverage',
      // Ratchet, not an allowance (api measured 91.1% lines): raise these when coverage
      // rises, never lower one to admit a regression. The 85% target
      // lives in docs/development/code-quality-targets.md.
      thresholds: { lines: 90, statements: 88 },
      // Product source only: generated clients, migrations, vendored
      // code, and the test scaffolding itself are not what the 85%
      // target is about.
      include: ['src/**/*.ts'],
      exclude: qualityExcludes,
    },
    globals: true,
    environment: 'node',
    // Bounded rather than one-worker-per-core: this suite compiles Nest DI
    // graphs, which are memory-hungry enough that a 16-core runner (or a
    // memory-constrained dev machine) thrashes. Replaces the jest era's
    // --maxWorkers=2.
    maxWorkers: 4,
    projects: underStryker
      ? [unitProject]
      : [
          unitProject,
          {
            extends: true,
            test: {
              name: 'integration',
              // evals/ rides this project rather than owning one: qa-evals
              // self-gates on RUN_MODEL_EVALS (spend), so a plain
              // test:integration run skips it.
              include: [
                'src/**/*.integration.test.ts',
                'src/db/*.query.unit.test.ts',
                'src/chats/recency-digest-upgrade/recency-digest-upgrade.query.unit.test.ts',
                'src/chats/chat-read.query.unit.test.ts',
                'evals/**/*.test.ts',
              ],
              exclude: ['evals/mcp-web-search-eval.test.ts'],
              // Self-provisions a throwaway worst-case-owner Postgres via
              // Testcontainers and clones it once per worker, so parallel files
              // never share a database. TEST_DATABASE_URL overrides that (no
              // container, and the caller's single database is shared).
              globalSetup: ['./vitest.integration.global-setup.mts'],
              setupFiles: [
                './vitest.integration.setup.ts',
                installBuiltInFeatures,
              ],
              // Parallel only when Vitest provisions the cluster: its global
              // setup clones one database per worker, which is what makes
              // parallel files safe. A caller-supplied TEST_DATABASE_URL is one
              // database, where parallel workers contend on it and a real RLS
              // regression could be misread as a flake — keep those sequential.
              fileParallelism: !externalTestDatabase,
              testTimeout: 120_000,
              hookTimeout: 120_000,
            },
          },
          {
            extends: true,
            test: {
              name: 'mcp-live-eval',
              setupFiles: [installBuiltInFeatures],
              include: ['evals/mcp-web-search-eval.test.ts'],
              fileParallelism: false,
              testTimeout: 120_000,
              hookTimeout: 120_000,
            },
          },
        ],
  },
});
