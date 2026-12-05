# apps/api

NestJS 11 API, application services, sole database owner, and host for
co-located or no-HTTP workers. OpenSpec owns behavior; this file owns commands,
boundaries, and traps. DB work follows [`src/db/AGENTS.md`](src/db/AGENTS.md).

## Ownership

| Path                   | Owns                                                  |
| ---------------------- | ----------------------------------------------------- |
| `src/runs/`            | dispatch, execution, workers, stream bridge           |
| `src/queue/`           | pg-boss for Runs, search workers, and session cleanup |
| `src/chats/`           | Chat/message API; dispatches via `RunDispatchService` |
| `src/db/`              | schema, migrations, global `TenantDbService`          |
| `src/tools/`           | registry and advertised-tool gate                     |
| `src/web/`             | `http(s)://` reads: adapters, admission, egress       |
| `src/instance-config/` | JSONC config, prompts, secret interpolation           |
| `src/testing/`         | HTTP integration helpers; excluded from build         |
| `evals/`               | opt-in model-graded tests; never CI                   |

Each feature owns one Nest module and exports services consumers need; never
re-provide them. `RunExecutionService` stays transport-neutral. The current
tool gate admits offered tools (all but those fully denied in
`tools.permissions`), then applies `tools.permissions` per call;
code-owned host tools still require the exact configured native file capability,
and offered alpha host `bash` stays under the same
`tools.nativeExecutorId` gate. Native mutations require durable pre-effect
fencing. Native `read` also fetches an absolute `http://` or `https://` locator
through the API process's own outbound HTTP, and a web locator binds no
executor identity. `read` is still a native tool, so it is offered only when
`machines.default` is configured and `tools.permissions.read` is neither
`false` nor a whole-tool reject. Every
derived locator — a redirect hop, an announced alternate, a suffix candidate,
or an `llms.txt` candidate — is admitted through the `read` permission group
before its request. Every resolved address is also judged against the `read`
group's rejects, and each request is pinned to an admitted address. Those
decisions are recorded beside the call decision and never through the
model-visible result. Requests carry `User-Agent: stead/<version>`, are never
retried, and stay inside the 10 s header, 30 s call, 5 MiB body (20 MiB for a PDF page), and
20-redirect bounds. Do not restore removed policy or env toggles.

Every permission decision goes through `decidePermission` (or
`admitPermission` for a `ToolContext`) in `src/tools/permissions/admit.ts`,
which alone owns permission-mode semantics. Pass the Run's effective mode, or
`OWNER_ROUTE` from an owner HTTP route with no Run. Never branch on the mode at
a call site; lint refuses an `evaluator` import outside `src/tools/permissions/`.

## Module boundaries

Each directory under `src/` is a module. The files at its root are its
interface; its subfolders are private to it. Import another module through a
root file, never through a subfolder. Tests and `src/testing/` may import any
module's internals: production imports alone decide which files are interface.
`pnpm lint:boundaries` (dependency-cruiser, [`.dependency-cruiser.cjs`](../../.dependency-cruiser.cjs))
enforces this, with two lists in that file:

- `PUBLIC_SUBFOLDERS`: `db/schema`, every `dto/`, and `queue/generated` are
  interface by design.
- `KNOWN_DEEP_IMPORT_TARGETS`: subfolders other modules still reach into. The
  list only shrinks. Never add an entry to make a new import pass; export what
  the caller needs from a root file instead.

The `no-runtime-circular` rule fails any runtime import cycle in production
code; type-only imports do not count, so move the shared piece into a file
both sides import instead.

A root file that no production code outside its module imports is not
interface, so it belongs in a subfolder. `pnpm lint:module-roots`
([`scripts/check-module-roots.mjs`](../../scripts/check-module-roots.mjs)) fails
such a file unless it is listed in `KNOWN_PRIVATE_ROOT_FILES`
([`scripts/known-private-root-files.json`](../../scripts/known-private-root-files.json)).
Only a test, `src/testing/`, or the module itself importing a file does not
count. The list only shrinks: the check also fails an entry that is no longer
private or no longer exists, and a new root file is never added to it. Six
entries remain because no subfolder fits them: `tools/grep.ts`, `tools/wait.ts`,
and `tools/bash-result.ts` are entered from other `tools/` root files or
clusters, which `tools-root-file-enters-only-its-folder` allows only through a
root file, and `git-state-normalize`, `job-reader`, and `pgboss-queue.service`
have no sibling file to share a subfolder with. Exempt by name: `*.module.ts`,
`*.controller.ts`, `*.feature.ts`, `cli.ts` and `*.cli.ts`, and the process
entries and files a `package.json` script runs by path.
Files directly in `src/` are out of scope.

`LEAF_MODULES` import no other module from production code. Before adding a
root file to a module, ask whether callers need it: a helper only the module
uses belongs in a subfolder.

Test support lives in `src/testing/`; only tests and other `src/testing/` files
may import it, so it stays out of the production build.

## Commands

```bash
pnpm --filter api dev
pnpm --filter api build        # also regenerates openapi.json
pnpm --filter api lint
pnpm --filter api typecheck
pnpm --filter api test
pnpm --filter api test:integration
pnpm --filter api test:evals
pnpm --filter api eval:compaction
pnpm --filter api test:mutation:dry
pnpm --filter api test:mutation
```

Integration tests self-provision Postgres; `TEST_DATABASE_URL` overrides.
Mutation testing covers API source with unit tests and the TypeScript checker.
CI mutates the lines a diff changed and requires 80% of the mutants on them to
be detected; a diff with no mutable line runs nothing. Manual full
runs report without a score threshold. Reports are ignored under `reports/`.
Restricted sandboxes may need local-bind permission for Stryker.

## Instance configuration

`stead.config.jsonc` is restart-applied and may be JSONC, YAML (anchors and
merge keys supported), or TOML — the format is chosen by the file extension
(`.jsonc`/`.json`, `.yaml`/`.yml`, or `.toml`). It owns providers, models, run
timers, trust proxy, tools, MCP, embeddings, and worker profiles. Without
`STEAD_CONFIG_PATH`, the single `stead.config.<ext>` under `apps/api` loads;
more than one fails boot. Bare env vars are not config;
only `{env:...}` and `{path:...}` interpolation expose environment values and
mark them secret.

Traps:

- Schema/reference errors fail boot with the bad path; provider reachability
  fails at request time. An empty provider key means keyless.
- Compaction is per model. Reasoning values are provider-owned, ordered tokens;
  presence of `models[].reasoning` declares availability.
- Prompt context is an explicit projection, never a user/database record.
- Never patch shared `Handlebars.Utils`. Sanitize in
  `instance-config/authored-text.ts` and keep the web mirror byte-identical.
- `SafeString("")` is truthy; omit absent/trimmed-empty keys.

A family of built-in capabilities is configured as a map keyed by name, as
`tools.webAdapters` is. `false` turns one built-in off, and `true` or a
settings object turns it on. A name that is not built in declares a new
instance and states its kind with `use`. `false` for the whole map turns the
family off. A name that is neither built in nor an object that sets `use` fails
startup. No shared helper exists until a third family needs one.

Provider accounts own credentials, headers, and destinations. The loader
resolves each model's `wire` from its explicit override or the account's kind
and exact model metadata. `provider-routing.ts` owns that decision for all four
catalogues. Never infer a vendor from `id` or a URL host, or switch accounts
after a protocol failure. Keep normalized routing metadata server-only.

Vendor profiles are `openai`, `anthropic`, `openrouter`, and `opencode-zen`;
explicit wire profiles remain for custom endpoints. Codex and Go retain fixed
subscription destinations. Go composes the existing Responses, Messages, or
Completions client with redirect rejection; its Completions path still omits
`stream_options.include_usage` because the gateway returns a malformed stream.
Only Codex accepts `accountId`. Wire overrides never change the account base.

Operator defaults, supported combinations, and shared-account examples:
[provider routing](../../docs/product/operator/providers/routing.md).
Go-specific transport constraints:
[OpenCode Go](../../docs/product/operator/providers/opencode-go.md).

`openai-responses` is not "official OpenAI": Ollama >= 0.13.3,
vLLM, and llama.cpp serve `/v1/responses`, while DeepSeek, GLM, LM Studio,
older Ollama, and most gateways serve Chat Completions.

Reasoning renders in the chat's Thinking panel on both wires and exports to
markdown with it, and it always comes from the adapter, never from Stead
parsing: `@ai-sdk/openai`'s Responses path supplies reasoning summaries and
encrypted reasoning, and `@ai-sdk/openai-compatible` normalizes
`reasoning_content ?? reasoning` inbound and re-injects `reasoning_content` on
outbound assistant messages. Never add a vendor parser, raw SSE parser, tag
extraction, or middleware for it. Persisted reasoning text is replayed on
later requests that continue the same Chat.

Accepted differences on the completions wire, none compensated by a shim: no
reasoning-model parameter handling (`max_tokens` to `max_completion_tokens`
remapping, stripping temperature/logprobs/penalties), so an OpenAI-shaped
reasoning model can be rejected for an unsupported parameter where the
Responses wire would have adapted the request; `logprobs`, `logit_bias`,
`prediction`, `service_tier`, `store`, `safety_identifier`,
`parallel_tool_calls`, prompt-cache fields, and web-search `source` parts are
unsupported; its usage converter has no `cacheWrite` field, which no cost
formula reads. Every streaming request asks for usage
(`stream_options.include_usage`) except on the Go transport, and no operator
setting turns that off: a server that rejects the field fails every streaming
request on that entry. Forced tool choice with `strict` tool schemas, error schemas,
and cache-read usage are not regressed.

Every text Stead sends to a model is built from a Handlebars template file:
system prompts, tool descriptions, context items, and compaction, title, and
sub-request instructions. Code supplies only values (data, identifiers, and
short derived facts) through the template context. Never write framing,
headings, instructions, or a list layout in TypeScript, and never concatenate
text onto a rendered template; add a variable or a collection and let the
template own the words.

Packaged prompt templates are the model-facing bodies Stead authors and ships,
and no operator can replace one. They live at
`apps/api/src/<module>/prompts/<surface-name>.md`, one file per distinct body,
named for the surface as the model sees it, and load through exactly one
module-level constant beside the render function:
`loadPackagedTemplate(__dirname, '<surface-name>')` from
`apps/api/src/prompts/template-engine.ts`. Variants inside one body are
branches on producer-derived booleans in that one file. Exported names keep
their kind and arity so identity comparisons and call sites elsewhere are
untouched: a string constant stays a string rendered from its template, and a
function keeps its parameters.

- `apps/api/src/prompts/tools/` holds operator-replaceable tool descriptions;
  `apps/api/src/tools/prompts/` holds packaged templates the module owns and
  no operator can replace. They are one transposition apart.
  `apps/api/src/prompts/` holds only the replaceable defaults
  (`chat-default.md` and `tools/*.md`); that directory split is what states
  which files an operator may replace.
- Adding a colocated `prompts/` directory is three edits: the directory; one
  glob in `.markdownlint-cli2.jsonc`
  (`apps/api/src/<module>/prompts/**`, the `**` form, because a bare directory
  path does not match in micromatch); and the same directory in
  the root `.oxfmtrc.jsonc` `ignorePatterns`, in gitignore directory form. Never a globstar such as
  `apps/api/src/**/prompts/**`: it also swallows
  `apps/api/src/prompts/chat-default.md` and drops its MD033 override. Also add
  one import per colocated directory to
  `apps/api/src/instance-config/prompt-built-runtime.contract.ts`, so a
  directory the `**/prompts/**/*.md` asset rule misses fails the build rather
  than a deployed worker.
- A template renders from its producer's own payload plus view values the
  producer derives in the same module: booleans for closed kinds, labels for
  closed reason codes, pluralized or joined strings. The engine has no
  comparison helper, so every comparison happens in TypeScript first. Derive an
  explicit boolean rather than relying on Handlebars truthiness for a number,
  since zero must be falsy and a `SafeString` wrapping an empty string is
  truthy.
- `user`, `chats`, `skills`, `model`, `context`, and `tools` remain reserved
  names in packaged rail templates. Operator templates retain `user`, `skills`,
  `model`, `context`, and `tools`; `chats.*` is retired and fails startup.
  A rail item is frozen into `messages.parts`, so personalization stays outside it.
- Packaged templates compile with `noEscape`: the engine escapes nothing and
  every mustache renders raw. The producer keeps calling
  `sanitizeAuthoredText` on exactly the values it neutralizes today, before the
  value reaches the template, and keeps grammar-safe identifiers and published
  paths raw. Never write `{{{ }}}`; it is redundant under `noEscape` and a
  false signal.
- The envelope is not template content. `renderContextItem` owns
  `<system-reminder producer= form=>` and `CONTEXT_ITEM_PROVENANCE`; templates
  are body-only.
- Every migrated or new surface needs an exact-output test or a literal pin
  before its constant is deleted: a mistyped variable renders empty silently.
  Precedence and path-guidance sentences differ between producers by design and
  are never copied from one template into another; the exact-output tests, not
  similarity, decide.

Template whitespace:

- The engine strips only whitespace after the last content in the file, so a
  file-final newline is harmless and nothing else is.
- A repeated line carries its separator as a leading newline, and the
  `{{/each}}` sits at the end of the last content line.
- A standalone closing block tag consumes its own line terminator, so a blank
  line that must follow a block needs an extra empty line or an inline
  `{{/if}}`.
- Use `{{~/if}}` only where the block ends the body; no `~` fix is mechanical,
  so re-render and re-diff after every change.
- A plain mustache alone on a line is never standalone-stripped.

Specs: [instance config](../../openspec/specs/instance-config/spec.md),
[model prompts](../../openspec/specs/model-system-prompts/spec.md),
[models](../../openspec/specs/available-models/spec.md), and
[personalization](../../openspec/specs/personalization/spec.md). Operator
procedure: [docs/product/operator/tool-prompts.md](../../docs/product/operator/tool-prompts.md).

## Model-context rail

Every newly authored `data-context` contribution stores its complete
model-facing envelope in `data.text`.

- Replay non-empty stored text and part order verbatim, including unknown
  producers/forms. Metadata never regenerates text; missing or empty text is
  inert.
- Temporal items persist instant and IANA zone and say "received", not
  "current".
- Historical events use the rail. Slowly changing complete state uses the
  prefix; faster state uses a frozen baseline plus rail deltas, rebaked only at
  compaction.
- Prefix changes notify the rail only for factual/assertional changes, not tone
  or format.
- Cross-chat content already persisted is not erased by deleting its source or
  withdrawing future consent.

Deploy producer-aware workers before authoring a new producer. Envelope changes
are a hard API/worker revision boundary. Specs:
[context injection](../../openspec/specs/context-injection/spec.md),
[temporal anchor](../../openspec/specs/temporal-anchor/spec.md),
[memory](../../openspec/specs/memory/spec.md), and
[recency digest](../../openspec/specs/chat-recency-digest/spec.md).

`shareRecentChats` defaults off. Consent covers existing eligible Chats, their
opening and latest assistant excerpts, and canonical Workspace bindings.
Withdrawal stops new disclosure. Deletion and withdrawal leave earlier digest
items, read observations, and historical prompt receipts intact.

## Tool schemas and MCP

- Preserve raw JSON Schema and `$schema`; compile while the executing worker
  composes the attempt's tool catalog. Invalid tools fail individually. SDK
  validation is primary; local parse is defense in depth.
- Every OpenAI function/dynamic tool is lowered with `strict: false`; do this at
  the provider boundary, never by rewriting persisted schemas.
- Queue redelivery restarts the tool loop only when no native or MCP attempt
  was recorded. Native write-capable tools require checkpoint or dedupe
  semantics; the worker records each native/MCP dispatch before invocation,
  and any redelivered Run with one settles as `outcome_unknown` without
  invoking the recorded operation again (open calls use durable results where
  present).
- MCP config supports stdio and Streamable HTTP. MCP tools are classified
  `unverified`; a configured server offers its operator-sourced tools, and an
  exact ID or `mcp__<server>__*` key in `tools.permissions` offers any source
  (the only way to offer a Workspace server's tools), and each call needs an applicable `tools.permissions`
  group. Remote metadata grants no authority.
- Stdio children receive only the SDK base env plus declared `env`, run
  unsandboxed as Stead, and have bounded/sanitized stderr. Only interpolated
  segments are protected.
- Declarations and execution bind exact IDs; config patterns never become
  durable/model identities.

Specs: [tool calling](../../openspec/specs/tool-calling/spec.md) and
[MCP tools](../../openspec/specs/mcp-tools/spec.md). Operator procedure:
[docs/product/operator/mcp-tools.md](../../docs/product/operator/mcp-tools.md).

## Search and recall

Hybrid FTS/trigram/title/vector search is live. The vector leg embeds the query
at request time (bounded per surface: 10 s tool, 1.5 s web) and falls back to
lexical silently on any failure. Embeddings default off. Once a vector key persists, its provider,
model, revision, dimensions, metric, and prefixes cannot be redefined. To move
a corpus: declare a new ID, repoint, backfill, verify coverage, remove the old
entry, then prune.

`search:backfill`, `search:coverage`, and `search:projection-coverage` fail
closed when RLS discovery helpers are unprovisioned. `search:retry-failed` and
`search:prune` use owner-scoped writes. Backfill only enqueues; it never calls a
provider. Removing an embedding model does not delete vectors; prune explicitly.
`search_conversations` supports two modes (content keyword search with optional
time ranges, and timeline activity-pointer discovery) and always returns
canonical results; HTTP admission and every `runs` consumer enforce projection
coverage. Chat history reads use `read` with `chat://` locators. See
[the runbook](../../docs/product/operator/conversation-recall.md) and the
chat-search/search-projection/conversation-read OpenSpecs.

## API conventions

- Constructor `@Inject(...)` decorators get their own line before the
  parameter.
- Endpoints use resource verbs, class-validator DTOs, and explicit response
  allowlists. IDs use typed pipes. Nullable fields are explicit and required.
  A streaming endpoint documents its transport contract.
- A default is a durable contract. A setting that sends owner data to a
  provider defaults off, and its documentation states, together, that enabling
  it covers existing data and that a disclosure cannot be taken back.
- Log at boundaries and failures. Per-request and per-token logs are noise.
- `apps/api/openapi.json` is generated and committed. Any DTO/controller/Swagger
  change must run API build and commit the result. Lint, types, and tests do not
  regenerate it.
- Chained casts are banned. Narrow consumer dependencies with exported `Pick<>`
  capabilities and explicit Nest tokens; let mock fixtures retain inferred
  Vitest types.
- API uses tsgo type-aware lint. Keep explicit node/vitest types and no
  `baseUrl`.
