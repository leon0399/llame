# Testing

## Layers

| Layer       | Proves                          | Naming/location                                                | Command                                                             |
| ----------- | ------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------- |
| Unit        | pure logic/hooks, no I/O        | co-located `*.test.ts(x)`                                      | `turbo run test`                                                    |
| Integration | real Postgres, RLS, queue, HTTP | co-located `*.integration.test.ts`                             | `pnpm --filter api test:integration`                                |
| Component   | browser behavior/a11y/visuals   | co-located `*.stories.tsx`                                     | `pnpm --filter <ws> test:stories`                                   |
| Product E2E | full user flow                  | `e2e/<surface>/*.spec.ts`                                      | `pnpm test:e2e`                                                     |
| Eval        | model-output quality            | `apps/api/evals/*.test.ts`; `apps/api/evals/compaction/run.ts` | `pnpm --filter api test:evals`; `pnpm --filter api eval:compaction` |

Component tests are Vitest Browser Mode: `@storybook/addon-vitest` turns each
story into a Chromium test. Stories run from the workspace that authors them:
`packages/ui` and `apps/web` each have a `stories` project
(`pnpm --filter <ws> test:stories`) rendered through apps/storybook's
configuration, so one `test:coverage` run measures a workspace's logic and its
rendered components together. A browser is therefore required for their
`test:coverage` but not for `test`, which runs the `unit` project alone.

On Linux the `storybook` dev shell supplies that browser:
`nix develop .#storybook --command pnpm --filter <ws> test:stories`. It points
`PLAYWRIGHT_BROWSERS_PATH` at a headless Chromium build the flake patches for
the Nix store, so a host without Chromium's system libraries runs the same story
tests as CI. `playwright install` is neither needed nor possible inside it,
because the directory is a read-only store path. The shell follows the
`playwright` catalog pin, so bumping that entry means bumping the revision and
archive hashes in `flake.nix`, and the Dev shell workflow fails when the two
disagree.

The shell carries only the headless build. `pnpm test:e2e` uses it too, with two
exceptions. `e2e/web/chat/pdf-attachments.spec.ts` selects the `chromium`
channel for its native PDF viewer, and a headed run (`test:e2e:headed`,
`test:e2e:ui`) needs the same full build. Run both outside the shell, after
`pnpm exec playwright install chromium`.

E2E also starts its own Postgres through Docker unless `POSTGRES_URL` points at
an external database, so the shell does not run it end to end. An external
database must already be provisioned. E2E neither starts, resets, nor migrates
it, and its fixtures still modify its data.

The merged report keys each statement by its remapped source location, and the
two projects remap through different transforms (Vite's SSR transform in Node,
Next's SWC plus the browser transform in Chromium). A file both projects execute
can therefore list one statement twice at slightly different columns, and only
one entry may be hit; line coverage is unaffected because it groups by line.
Files that only stories execute are counted once:
`patches/vitest@4.1.11.patch` backports vitest-dev/vitest#11531, without which
a tested file under a `(group)` route directory was also re-added as an
all-zero uncovered file.

Every workspace with tests has a `test:coverage` script that enforces its
coverage ratchet; root `scripts/` uses `pnpm test:scripts:coverage` (Node's
built-in coverage). CI runs only these, never the plain `test` scripts.

Use unit/integration when a function or repository call proves behavior; use a
story for one browser component and product E2E for a cross-app user flow.
Tooling guards may live in the owning workspace's test directory.

## Rules

1. `*.test.ts(x)` is Vitest everywhere. Only root `e2e/` uses Playwright
   `*.spec.ts`; Nest does not scaffold tests.
2. `.integration` means real Postgres. Plain tests have no external dependency.
3. Integration global setup provisions a non-superuser, schema-owning Postgres
   through Testcontainers, migrates, provisions RLS, and clones the result into
   one database per Vitest worker, so integration files run in parallel without
   sharing rows, locks or notifications. Docker is the only prerequisite for the
   database; suites that drive the Rust Machine daemon also need the built
   static binary (`pnpm --filter machine build`). Build it inside the Nix
   development shell, which provides `rustup`; suites fail naming that command
   when the binary is absent. `TEST_DATABASE_URL` overrides and runs the files
   sequentially against that one database. Missing DB fails loudly.
4. Test gates are uncached. Unit/coverage disable Turbo cache; integration,
   eval, and E2E run outside Turbo.
5. Component DOM/interaction assertions belong in story play functions. Keep
   jsdom for headless hooks, Query cache logic, and temporarily containers that
   mock at least three modules, router, or AI streaming; add a one-line reason.
6. Product E2E has one directory per user surface; app tests stay with apps.
7. Tenant changes ship an RLS cross-tenant integration test and a separate
   app-layer authorization unit test.
8. New apps follow the same shape and own integration setup only when they own
   an external dependency.
9. Retry is diagnostic. In CI, Playwright retries twice and
   `failOnFlakyTests` keeps a recovered test red; local runs use zero retries.
   Never fix flakes with wider timeouts/retries.
10. E2E builds and starts production web and rejects occupied ports. Do not turn
    dev compilation races into assertion waits or readiness endpoints.
11. Reject tautologies: mock-return echoes, implementation-derived expected
    values, call-only assertions when effects matter, and snapshots with no
    independent oracle. Mutate the implementation; a green test measured
    nothing.
12. Nest integration tests that drive HTTP through supertest call
    `await app.listen(0)` once in setup, never only `app.init()`. Against an
    un-listened server, each request listens and then calls `server.close()`
    when it ends, which also destroys idle connections, so a request
    overlapping another one's end can fail with `ECONNRESET`.

Importing a constant is valid when asserting an invariant. Recomputing the
implementation from that constant is not. Every wire key, cap, or key factory
needs one literal anchor in its test file; sibling tests may then compose with
the constant. Iterating an implementation list is tautological only when the
expected values come from that same list.

## Mutation testing

Mutation covers API, config-interpolation and runtime-safety business logic.
Web/UI, tooling, browser, integration, and E2E behavior stay in their existing
gates.

```bash
pnpm test:mutation:dry
pnpm test:mutation
pnpm test:mutation:changed --base origin/master
```

A pull request mutates the lines its diff changed, and every mutant on them
must be detected. `git diff -U0 --ignore-blank-lines` against the merge base
gives the changed lines per file; a hunk that only adds or removes blank lines
holds no mutant and selects nothing. Only mutant sources contribute, so a range
in a test, a fixture, a migration, a generated artifact or a configuration file
selects nothing. Ranges within three lines of each other merge; a file touched
in many places contributes many ranges and is never collapsed to the whole
file, because that would measure lines the pull request never wrote. Two edits
that only an inserted blank line joins stay separate ranges, so a mutant node
spanning both, such as a multi-line object literal, is not measured.
`coverageAnalysis: perTest` selects covered tests for runtime mutants. The API
keeps [`ignoreStatic: false`](https://stryker-mutator.io/docs/stryker-js/configuration/#ignorestatic):
module-initialized schemas must be mutated before import and checked against
all related tests. A first dynamic importer does not identify every schema
consumer. This costs more time for static mutants; the changed-line scope and
80% gate stay unchanged.
Do not narrow static-mutant runs with `--testFiles`; restrict mutation ranges
instead, so module-load activation still runs before related test imports.

The gate is a level over the changed lines: the score across them must reach
80%. A changed line that carries no mutant at all — a declaration, a type-only
expression — passes, because there was nothing for a test to detect. Untouched
legacy debt is never measured, so it cannot fail a pull request, and no prior
measurement, stored index, cache key or environment fingerprint is involved:
the scope is computed from the pull request's own tree and cannot go stale.

In CI the API's changed files are split across six shards by changed-line
count, whole files only, and one gate job scores every shard's report together
(`mutation-changed-lines.mjs run --shard 2/6`, then `gate <reports…>`). A shard
prints its own score but never fails on it, and the gate fails if any shard
did not finish.

What this does not catch: coverage removed without changing a source line. A
diff that only weakens or deletes a test changes no mutant, so review is the
check that sees it. A full-corpus run (`pnpm test:mutation`) is available on a
workstation when a wider measurement is wanted. [The redesign
record](mutation-gate-redesign.md) has the reasoning and the alternative
considered.

A diff with no mutable line in a workspace runs nothing there and passes.
Documentation, frontend, CI wiring, Git ignore rules, lint configuration and
mutation tooling therefore need no mutation execution without being enumerated
as exemptions.

Each package remains runnable directly; reports live under ignored workspace
`reports/` directories. `--workspace packages/runtime-safety` narrows local
execution. Direct `test:mutation` runs report MSI over the whole corpus without
enforcing a threshold. See the [measurements and
alternatives](../research/development-pipeline.md).

## API DAST

The `API DAST` jobs (`.github/workflows/dast.yml`) compile the API and the
packages it imports once, boot that build on a throwaway stack from the
e2e fixtures (`.github/actions/dast-stack`: Postgres, mock model, mock MCP),
register two users, and scan it from `apps/api/openapi.json` with two
Dockerized scanners, pinned by digest:

- Schemathesis (`scripts/dast/schemathesis.toml`): every check, including
  `ignored_auth` and `object_level_authorization`, which replays one
  registered user's reads as the second user. It runs as five legs, each on
  its own stack: four fuzzing legs over disjoint operation tags (the last
  excludes the others' tags, so a new tag is still fuzzed) and one stateful
  leg over every operation. Schemathesis repeats fuzzing and stateful testing
  until its time budget is spent; on pull requests and master each fuzzing
  leg gets 165 seconds and the stateful leg 240, the same 15 minutes in total
  as the single run they replace, and nightly runs triple every budget.
- ZAP's API scan (`scripts/dast/zap-plan.yaml`): OWASP passive and active
  rules, authenticated as the first user. It fails on Medium and High alerts.

Server-sent event streams and session revocation are excluded, and rate limits
are lifted for the same reason as in Playwright. The workflow runs nightly with
a fresh Schemathesis seed, by manual dispatch, and on pull requests and pushes
to master that change the API, a workspace package it imports, the Machine
daemon or its Rust inputs, the e2e support fixtures, the Postgres setup under
`docker/postgres`, the scan, the setup actions, or the workspace manifests and
lockfile. Other changes do not start it, so its jobs are absent rather than
skipped. Pull requests and master use a fixed seed, so a finding reproduces on
the next push and with the `curl` or `st replay` command in the report.

Each job uploads its reports as an artifact. ZAP's native SARIF report is also
uploaded to code scanning after `scripts/dast/relocate-zap-sarif.jq` anchors
each result to its operation's line in `apps/api/openapi.json`, since code
scanning rejects ZAP's URL locations; the scanned method and path stay in the
message. Schemathesis has no SARIF output. Findings have no baseline: a job
stays red until its findings are fixed.

## CI mapping

The product CI workflow runs typecheck and calls the Build, Tests, Mutation
testing, and Product e2e workflows. Each supports manual dispatch. For
Mutation testing, supply the base revision whose changes you want to measure.

On pull requests and pushes, one job checks the Git diff before the product
jobs start in parallel. It uses the runner's Node and skips workspace
installation. Changes limited to documentation, OpenSpec, or agent
instructions skip product checks. Unknown paths, runtime prompts under
`apps/api/src/prompts/`, dependencies, and build configuration run them.
The detector checks both paths on renames and the full range on pushes.
Typecheck and Build run on their own nightly schedules.

Fixed-name required jobs report as skipped when product work is out of scope.
Required matrix jobs retain their check names with no test steps or browser
containers.

- Lint runs Oxlint, Markdown, API contract checks, dead code, duplication,
  Halstead difficulty, and strict OpenSpec validation. Format and Workflow
  lint run separately. These checks also run on documentation-only changes.
- Rust runs on changes to the daemon, crates, Cargo configuration, or shared
  protocol inputs. Formatting, Clippy, tests, and the two musl builds run in
  parallel. Nextest runs unit and integration tests, and Cargo runs doctests.
  Run `pnpm lint:rust` locally for rustfmt and strict Clippy.
- Cargo Machete checks for unused direct dependencies. Cargo Deny checks both
  lockfiles for advisories, licenses, and registry sources. Its weekly run can
  catch new advisories against an unchanged lockfile.
- The Rust fuzz workflow uses a pinned nightly to exercise Machine configuration
  and gRPC request decoding. It starts with the fixtures in `fuzz/seeds/` and
  uploads failing inputs for replay.
- Run `cargo bench --locked -p llame-machine --bench file_service` to measure
  paged search and `ReplaceText` on repeated near-matches. The benchmark uses
  the file service over loopback and excludes fixture setup. The manual Rust
  benchmarks workflow uploads the Criterion report. Compare runs on the same
  host and use shared-runner timings for investigation.
- API DAST starts independently on relevant changes, on its nightly schedule,
  or by manual dispatch. Schemathesis and ZAP each wait for the API build
  artifact and then start in parallel.
- The api suite runs as four Vitest shards (`test:coverage:shard`), each on
  its own Testcontainers Postgres, with thresholds off. They upload blob
  reports, and the `api` job merges them (`test:coverage:merge`), so
  thresholds, CRAP, the Codecov flag and JUnit cover the whole suite. It fails
  if any shard did not finish.
- Each test leg uploads its report to Codecov as its own flag;
  `.github/codecov.yml` also groups paths into components by SPEC area.
  Codecov reports trends and pull request deltas; the thresholds stay the gate.
- Each leg's `test:coverage` also writes JUnit to `coverage/junit.xml`, and
  `.github/actions/upload-test-results` uploads it to Codecov Test Analytics
  split by the [layers](#layers) above: `scripts/split-junit-by-layer.mjs`
  sorts suites by file name, so an upload carries the leg's flag plus `unit`,
  `integration`, or `component`. Product E2E uploads Playwright's JUnit as
  `e2e`, and each [API DAST](#api-dast) Schemathesis leg uploads as `dast`,
  apart from the layers. Test Analytics only reports; no gate reads it.
- Evals never run in CI. The [compaction eval](compaction-eval.md) is a
  provider-backed script rather than a Vitest test and remains explicitly
  opt-in.

## Tracked follow-ups

- Move the remaining story-eligible web component tests under rule 5; delete
  jsdom coverage only after equivalent story assertions exist. Thirty-one
  pairs are done (`chat-item`, `effort-selector`, `effective-context-inspector`,
  `tool-cap-notice-part`, `memory-section`, `app-sidebar-admin-entry`,
  `org-tree`, `members-panel`, `command-palette`, `share-chat-dialog`,
  `chat-item-dialogs`, `project-dialogs`, `org-unit-dialogs`,
  `app-sidebar-pinned`, `chat-page.markdown-loading`, `chat-page.models`,
  `chat-page.permission-mode`, `chat-page.target`, `chat-page.compaction`,
  `login-form`, `register-form`, `model-switch-boundary`, `settings-page`,
  `project-page`, `sidebar-row-title`, `chat-load-older`, `app-sidebar`,
  `shared-chat-page`, `project-list-sidebar`, `personalization-section`,
  `chat-list`), which completes the `chat-page.*` suites. Send failures must
  exercise the real chat transport against failed HTTP responses, including
  composer image restoration and target restoration; do not mock the chat
  engine. `sidebar-row-title` keeps its no-`ResizeObserver` case in jsdom,
  since Chromium always has one.
  `model-switch-boundary` renders a `packages/ui` component, so its story stays
  beside it there. The remaining candidates need a story written first.
- Remove dead in-file DB guards when touching those suites.
- Add CRAP to `packages/ui`'s `test:coverage` once `MessageAttachment`,
  `rewriteChildrenByValue`, `detectPrimaryModifier` and `getTimeOfDay` are
  covered; each scores above 42 with zero coverage.
- Enable remaining Vitest style rules one at a time and repair their scope.
