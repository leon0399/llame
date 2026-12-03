# Agent instructions - Stead

Stead is a personal-first **meta-harness**: it owns Chat/Run identity, lifecycle,
provenance, and isolation; peer coding agents (ACP, A2A, and similar) stay
executor adapters. See [VISION.md](VISION.md).

[SPEC.md](SPEC.md) indexes cross-cutting architecture; OpenSpec owns capability
behavior. `CLAUDE.md` and `GEMINI.md` link here.

@README.md

@CONTRIBUTING.md

@CODING_STANDARDS.md

@CLAUDE.local.md

`CLAUDE.local.md` is optional and gitignored; tracked instructions must not
depend on it.

## Former name

Stead was called llame. A few identifiers keep that name because stored data
or applied migrations depend on it: the `llame_*` SQL functions and the
`llame_changes` channel, the `llame:` hash domain tags, and the
`providerMetadata.llame` key in stored message parts. Never rename them. Archived
OpenSpec changes, dated research notes, and existing `CHANGELOG.md` entries keep
the old name as history.

## Prior art

Research, design, proposals, and reviews of agent or product behavior start
from prior art: [OMP (oh-my-pi)](docs/research/harnesses/oh-my-pi.md) first for
the agent loop, tool contracts, and coding capabilities;
[OpenClaw](docs/research/harnesses/openclaw.md) first for broader product
behavior such as channels, memory, and transcript search; then the ranked
[harness index](docs/research/harnesses/index.md) for targeted alternatives.
Adapt what you find to Stead's ownership, lifecycle, provenance, and isolation
contracts; Stead's specs stay authoritative.

## Documentation authority

- [REVIEW_GUIDE.md](REVIEW_GUIDE.md): reviewer judgment.
- [VISION.md](VISION.md), [ROADMAP.md](ROADMAP.md): direction and unshipped work.
- [docs/architecture/threat-model.md](docs/architecture/threat-model.md):
  trust boundaries, security invariants, and accepted risks.
  [SECURITY.md](SECURITY.md): vulnerability reporting and report scope.
- [SPEC.md](SPEC.md), [`openspec/specs`](openspec/specs): architecture and
  shipped behavior. [`openspec/changes`](openspec/changes) owns proposals and
  archives.
- [CHANGELOG.md](CHANGELOG.md): shipped chronology, compiled from
  `.changeset/` entries ([CONTRIBUTING.md](CONTRIBUTING.md)).
- [DESIGN.md](DESIGN.md): UI language.
- [docs/product/glossary.md](docs/product/glossary.md) (also at the root as
  `GLOSSARY.md`): domain terms; OpenSpec owns their behavior.
- [docs/index.md](docs/index.md) and [docs/AGENTS.md](docs/AGENTS.md): documentation tree and authoring rules;
  [docs/development/testing.md](docs/development/testing.md) and
  [docs/product/operator/scaling.md](docs/product/operator/scaling.md): test
  placement and runtime topology.
- [`docs/research`](docs/research): noncanonical evidence.

Put commands and traps in the closest `AGENTS.md`, capability behavior in
OpenSpec, architecture in `SPEC.md`, trust boundaries and accepted risks in
the threat model, owner-visible tool and locator behavior in
`docs/product/reference/`, operator procedures in `docs/product/operator/`, and
contributor process in `docs/development/`. The spec wins any disagreement.

## Glossary

Use these terms, and their capitalization, in code, specs, docs, and issues.
Name a new concept only after checking it does not collide with one here;
add it to the glossary when it ships.

@docs/product/glossary.md

## Repository

pnpm 12 + Turborepo; TypeScript for web, API, and workers, and Rust for the
Machine daemon (`apps/machine`, `crates/`); Node >=22.19 (`.node-version` pins
22.23.1).

| Path                         | Owner                                                     |
| ---------------------------- | --------------------------------------------------------- |
| `apps/api`                   | API, services, database, co-located and dedicated workers |
| `apps/web`                   | thin Next.js client; no database                          |
| `apps/storybook`             | Storybook runtime and browser tests                       |
| `packages/ui`                | shared shadcn components and stories                      |
| `packages/config-typescript` | shared tsconfig presets                                   |

## Root commands

```bash
pnpm install
pnpm dev
pnpm lint
pnpm format
pnpm test:mutation
pnpm test:mutation:dry
pnpm test:e2e
pnpm test:e2e:ui
pnpm test:e2e:headed
pnpm test:e2e:debug
pnpm test:e2e:report
```

Build workspaces sequentially. Use `pnpm --filter <workspace> build`; if a full
build is required, use `pnpm exec turbo run build --concurrency=1`. Never run
the unbounded root `pnpm build`.

Playwright owns its Postgres, migrations, API, model/MCP fixtures, and
production web build unless `POSTGRES_URL` points at an external database;
that database is neither started, reset, nor migrated. Stop services using its default ports
`4300/4301/55433/4302/4303/4304` and any Next process using `apps/web` before
E2E. Authenticated tests use `e2e/support/fixtures.ts`; destructive session
tests use `freshAccount`.

## Local database

Copy `apps/api/.env.example` to `apps/api/.env.local`, then:

```bash
pnpm db:up
pnpm db:reset
pnpm db:migrate
pnpm db:provision-rls
pnpm db:studio
pnpm db:psql
pnpm db:logs
```

`apps/api/src/db` owns the schema. See its
[AGENTS.md](apps/api/src/db/AGENTS.md) for migrations, RLS, and provisioning.

## Pre-launch evolution

Until the first production deployment:

- Remove obsolete internal code, schemas, APIs, aliases, and transitional paths
  directly. Do not add compatibility shims, dual reads/writes, or preservation
  backfills unless requested.
- Update internal callers and tests atomically.
- Test databases are disposable; Leo's running instance is not. Agree before a
  change discards its chats.
- Migration history is replaceable only with a coordinated baseline change.
  Never change statements in an already-applied migration without resetting
  every database that ran it; comment-only edits are safe.

These invariants remain: tenant tables use enabled and forced RLS with trusted
identity and fail closed; migrations remain transactional, idempotent, and
deterministic; secrets never reach logs, errors, model context, or owner output.

## Repository conventions

- Modified cyclomatic complexity stays `< 25`. Extract only at a responsibility
  boundary; no metric gaming or inline disables.
- Use Drizzle for DB access and generate migrations by default. A manual
  security/data step follows the SQL-comment contract in
  [apps/api/src/db/AGENTS.md](apps/api/src/db/AGENTS.md).
- Use conventional commits.
- Root `.oxlintrc.json` declares each rule once. Workspace configs only extend,
  scope environments, ignore generated/vendor files, or record narrow reviewed
  exceptions. Fix code rather than weakening a repository rule.
- `pnpm lint` owns repository rules. Chained assertions, including
  `as unknown as T`, are banned; narrow or validate the boundary.
- Product Markdown is part of `pnpm lint` and available directly through
  `pnpm lint:markdown`; lint commands reject unused disables.
- Follow [docs/development/testing.md](docs/development/testing.md). DB suites never skip silently.
- UI uses [DESIGN.md](DESIGN.md), shared primitives, and semantic tokens.
  `@shadcn/lint` enforces this through oxlint: components own their color,
  typography, spacing, shape, effects, and motion, and call sites may only add
  layout classes. Reach for the component's `variant`/`size` before its
  `className`, keep values on the Tailwind scale, and never add a theme token
  to launder a raw palette color. `packages/ui/.oxlintrc.json` exempts
  `src/components/**` from the ownership rules, since those files are the
  design system.
- Preserve `messages.parts` and stored order. Only declared display-only parts
  stay outside model history; compaction replaces only its explicit prefix.
  New replay transforms or omissions require a spec.

## Storybook MCP

When connected, Storybook tools are authoritative for props and stories. Read
story instructions before editing. After a rendered UI change, run story tests
and return preview URLs. For shared files without their own story, use consumer
stories.

## Security

- Identity comes only from authentication, never caller-controlled scope.
- Enforce tenant isolation in the datastore and fail closed without identity.
- Omit or gate any reachable surface that cannot yet be secured.
- Data/auth/tenancy changes state threats up front and ship a negative isolation
  test.
- Never expose credentials, resolved secret values, or tokens. Keep
  server-resolved host paths private; command-produced host paths may appear
  in output from explicitly allowlisted host `bash`, under the
  [bash execution contract](openspec/specs/bash-execution/spec.md).
- Stop for a decision if a change may weaken isolation.

## Current runtime traps

- Every Chat Run uses pg-boss. HTTP enqueues and streams events;
  `RunExecutionService` stays transport-neutral.
