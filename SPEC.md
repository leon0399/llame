# Stead current architecture

**Status:** Current cross-cutting contract. Updated 2026-10-06.

This file records system boundaries and invariants that span capabilities. It is not a future feature inventory, release plan, API catalogue, schema sketch, or research report.

## 0. Document authority

| Question                        | Source of truth                                               |
| ------------------------------- | ------------------------------------------------------------- |
| What Stead is and what runs now | [README.md](README.md)                                        |
| Product direction and deferrals | [VISION.md](VISION.md)                                        |
| Sequenced unshipped work        | [ROADMAP.md](ROADMAP.md) and linked GitHub issues             |
| Shipped history                 | [CHANGELOG.md](CHANGELOG.md)                                  |
| Cross-cutting architecture      | This file                                                     |
| Trust boundaries and risks      | [Threat model](docs/product/threat-model.md)                  |
| Shipped capability behavior     | [`openspec/specs`](openspec/specs)                            |
| Proposed capability changes     | [`openspec/changes`](openspec/changes)                        |
| Database shape                  | [`apps/api/src/db`](apps/api/src/db) and generated migrations |
| API contract                    | Code-first OpenAPI served by `apps/api`                       |
| Research and alternatives       | [`docs/research`](docs/research)                              |
| Contributor rules               | [AGENTS.md](AGENTS.md) and child `AGENTS.md` files            |

When prose conflicts with code or a capability spec, treat the prose as stale and repair it with the behavior change.

## 1. Product boundary

Stead currently provides authenticated multi-user Chats, durable agentic Runs, operator-configured models, owner-only Projects, hybrid Chat search, owner-scoped personal Markdown Knowledge reads, and a bounded tool loop over Chats, Knowledge, configured native file, and operator-configured remote MCP tools.

A Project currently groups one owner's Chats and supplies its literal
owner-authored instructions to their Runs at execution time. It does not grant
shared membership, own knowledge, attach tools, or provide a filesystem
Workspace. See [`openspec/specs/projects`](openspec/specs/projects/spec.md).

Future behavior belongs in [VISION.md](VISION.md) until sequenced in the roadmap and specified through an OpenSpec change.

### 1.1 Distributed direction is not current architecture

The future Surface, Node, Personal Realm, Sandbox, and governing-authority boundaries described in [VISION.md](VISION.md) are not current runtime objects merely because the terminology is canonical. An entered Workspace is the current-runtime exception: it is an owner-scoped binding on one Machine, represented by a canonical `machine://` root, the Machine name, and a generation. Machines are experimental: the host Machine is the `machines.hosts` entry named by `machines.local` and is reached through its own daemon child; another Machine is reached over SSH, and only tool execution crosses to it; the Run loop, credentials, and native effect fence stay on the hub (see [`remote-machines`](openspec/specs/remote-machines/spec.md) and [docs/product/operator/machines.md](docs/product/operator/machines.md)). No Workspace registry, Node enrollment, cross-node execution placement or handoff, or foreign-authority mount ships.

No first-party CLI or Android Node, standalone personal store, Node enrollment, Personal Realm mirroring, or foreign-authority mount ships. The current web, API, and worker processes form one installation and one PostgreSQL ownership boundary. A dedicated worker is an operational process role inside that installation, not an autonomous personal Node. A current Project is not a filesystem Workspace, Knowledge Space, Personal Realm, or security boundary. The hosted Knowledge Space ID is a portable logical identity, while its owner row and configured filesystem child remain installation-local bindings. Future terminology must not be projected onto present APIs, database rows, or deployment roles without a shipped capability spec.

## 2. Conversation continuity

### 2.1 Compaction checkpoint

Context compaction stores an RLS-scoped `checkpoint` message row with one summary `data-context` part and an `absorbed_through_seq` boundary. Source messages remain unchanged; there is no separate `compactions` table, replacement history, or lineage. Checkpoint rows are excluded from the public messages policy and public projections. Model context becomes the stored checkpoint text plus retained later user and assistant messages; no tool records cross a checkpoint. A Run attempt evaluates automatic compaction once, before its first model step. An owner may also request compaction on an idle Chat with `/compact`; it starts a durable compaction Run with no user message and the model settings of the command send. Admission rejects the command when no rows remain to absorb, when another Run is live, or when the send model settings are invalid. Automatic compaction still uses the previous completed Run's model, prompt receipt, and effort with no tool declarations when a prepared request does not fit the Run's model, and fails `context_incompatible` instead of truncating when that source is unavailable or the summary still does not fit. Otherwise it compacts once the measured size — the previous completed reply's final-request size plus the estimate of the later rows, or the whole-request estimate — reaches the Run model's threshold, summarizing through the attempt's own model, pre-re-bake prompt, schema-only declarations, and effort. The checkpoint and its re-baked digest, skill-catalog, and workspace epoch state commit in one transaction before the attempt renders its prompt and receipt, and survive a failed attempt. See [`apps/api/src/compaction`](apps/api/src/compaction), [`chats.ts`](apps/api/src/db/schema/chats.ts), and [`model-system-prompts`](openspec/specs/model-system-prompts/spec.md).

During a live Run, `/compact` may be steered to the next step boundary or
delivered as an interrupt that stops the in-flight step before compaction.
Mid-turn compaction closes the current reply, absorbs it through the checkpoint,
and continues the Run from that checkpoint with a host-message notice carrying
the owner's current request. A failed summary leaves the checkpoint unpublished
and the Run continues without compaction.

### 2.2 Owner forks

An owner fork is a literal same-owner copy of a selected durable prefix: every user and assistant message in the prefix with its original timestamp and usage, and every checkpoint whose `absorbed_through_seq` boundary is in the prefix, with copied boundaries and re-bake markers remapped onto copied checkpoint rows. The copy renders the same model-facing context its source would, creates no Run, and mutates no source, while the shared fork path stays a text-only public projection carrying no checkpoint, baseline, usage, timestamp, or copied creation time. See [`chats.service.ts`](apps/api/src/chats/management/chats.service.ts) and [`owner-chat-forks`](openspec/specs/owner-chat-forks/spec.md).

## 6. Identity and ownership

Authenticated identity comes from the server-validated opaque session. Client input and model arguments never select the acting user or tenant scope.

### 6.1 Organizational units

Nested organizational units, memberships, inherited roles, and external identities ship as identity foundations. See [`org-units`](openspec/specs/org-units/spec.md), [`org-memberships`](openspec/specs/org-memberships/spec.md), and [`external-identities`](openspec/specs/external-identities/spec.md).

## 7. Authorization and roles

Authorization fails closed. Tenant-owned tables use PostgreSQL RLS with `ENABLE` and `FORCE`; queries run with a transaction-local trusted user id.

### 7.1 External identities

External identity mappings bind a provider subject to one Stead user. They are an identity primitive, not a channel permission grant.

### 7.2 Organizational access

Org-unit access and inheritance follow OpenSpec. They do not imply shared access to Projects, Chats, tools, or future knowledge.

Org-unit records also store and return opaque node-scoped `settings`; interpretation and inheritance are deferred to #46. See [`org-units`](openspec/specs/org-units/spec.md).

### 7.3 Roles

Current roles are `owner`, `admin`, `maintainer`, `member`, `viewer`, `guest`, and `service_account`. Capability authorization remains explicit.

### 7.5 Approvals

Operator allow/reject tool-call permissions ship: a startup-loaded `tools.permissions` policy is evaluated at the shared execution gate and a rejection is a non-fatal `permission_denied` observation. A per-Run `default | read-only | bypass` permission mode also ships, gated by `tools.permissionModes` (default `["default"]`); `bypass` skips `tools.permissions` evaluation, so every offered built-in is callable, while the other mandatory controls remain, and a tool that is not offered stays uncallable, and `read-only` caps admission to reads and plain Workspace transitions before the policy is evaluated. An interactive approval workflow does not ship (#778). Authentication, RLS, tool classification, the derived tool offer, and native effect fencing remain mandatory.

## 9. Chats and durable Runs

A Chat is the persistent conversation container. A Run is one queued agentic turn for a user message.

Assistant usage sums provider-reported usage from every model request in the
Run attempt; `complete` marks whether that aggregate covers the Run's spend,
and failed or cancelled Runs keep their known usage. `usage.contextTokens` is
recorded when every model step of the attempt reported a usage receipt and the
final request reported a count; otherwise the next trigger estimates the
request. Every newly written assistant and published checkpoint usage record
stamps its resolved `billing` mode at write time. See
[`run-usage-accounting`](openspec/specs/run-usage-accounting/spec.md).

A Chat send may name `delivery` (`queue` today). During a live Run the message
waits in the Chat's pending items instead of getting 409: the owner lists them
at `GET /api/v1/chats/:chatId/deliveries`, withdraws one at `DELETE` on the
item and gets its text back, and every connected device sees the list change
over the live channel (`chat.deliveries`). Pending items are owner-scoped rows
under forced row-level security and are not copied by a fork.

### 9.3 Run state

The runtime uses active states `queued` and `running_model`, waiting states `awaiting_jobs` and `awaiting_quota`, and terminal states `completed`, `failed`, `cancelled`, and `expired`. The database enum retains additional reserved states for migration compatibility; they are not current runtime behavior. Terminal state is immutable, and per-chat single-flight permits at most one non-terminal Run. A Run's assistant reply exists from the first model request of its first dispatched attempt: that attempt's dispatch transaction creates it with `running` usage naming the attempt, a retry's dispatch transaction resets it, and history, shares, forks, and the chat list skip it while it is `running`. Every terminal path finalizes the reply in its own terminal transaction — completion, failure, cancellation, expiry, dead-letter expiry, cancellation before start, native recovery, pickup failure, the claim-time transitions, and expiry by a new message — from the attempt's live parts when it holds them, otherwise rebuilt from the events of the attempt the reply names with its stored in-Run items in place; a Run that never dispatched gets no reply. No reader may therefore observe a Run as terminal while its reply is not yet final, because the terminal event is what makes clients refetch. An executor still streaming when a recovery path ends its Run can only replace that reply with its partial answer after the fact. A message sent with `delivery: "queue"` while a Chat has a live Run does not
answer 409. It is stored as a pending item in `chat_deliveries` and answered
202, with no message row and no Run. When a Run completes, its terminal
transaction takes the Chat's first pending `queue` item, stores it as a user
message under the item's id, and creates its Run with the settings the item was
sent with; each item starts one Run after the one before it completed, and an
item whose model, effort, or permission mode a send would no longer accept stays
pending. A Run that ends `failed`, `cancelled`, or `expired` promotes nothing,
so the queue is paused until the owner sends a message, which starts its Run
first, or a follow-up Run completes; withdrawing an item does not resume it. A
Chat that is archived or gone promotes nothing. A send with `delivery` to an idle Chat starts a
Run like any send. See
[`run-steering`](openspec/specs/run-steering/spec.md)
and [`durable-runs`](openspec/specs/durable-runs/spec.md).

A step request with a classified usage-limit reset in the supported wait window
persists an attempt-fenced quota checkpoint and delayed wake job. No worker
executes the Run while it is `awaiting_quota`; its Chat remains in single-flight.
Quota wait time is excluded from the Run budget. Only its deadline or cancellation
wakes it, and pending deliveries wait until the resumed request reaches a step
boundary. The logical request count survives a reclaimed wake independently of
reply-prefix restoration and closes with `run.quota_recovered` on success.

A model send that fails after it streamed a complete tool call is never sent again. The Run waits for the started calls of that send to settle. It then keeps the reply through its last tool part, drops the text and reasoning after it as the cut, and stores a `provider-failure` notice directly after the last result. The notice names the failure label and never carries a provider message. It is kept in every outcome, so later requests and owner Continue carry it. The Run continues with the next step under the request-retry count of the failed request, so the initial send and up to ten retries share one allowance. A send that ends without failure ends the count, and a steer, interrupt, or notice delivery at the step boundary starts a segment with a new count. A failure class with no retry fails the Run with the kept parts and the notice. After a started call, a `quota_exhausted` or `rate_limited` failure with a reset in the quota wait window parks the Run once its calls settle. The entry transaction stores the kept parts and the notice and names the cut. The woken Run delivers pending items at the boundary, then sends the next step from that checkpoint, and the wait count carries. A `quota_exhausted` failure with no reset, a `rate_limited` failure with no reset and a delay hint more than 60 seconds away, or a reset beyond `runs.quotaWaitMaxSeconds` fails the Run with the notice. A reset or delay hint within 60 seconds is a request retry. See [`provider-failures`](openspec/specs/provider-failures/spec.md).

Runs have kind `turn` or `compaction`. A compaction Run has no triggering
message or follow-up action, holds the Chat's single-flight slot, and publishes
its checkpoint without writing a user or assistant message. The owner starts
one with `/compact` on an idle Chat; it uses the command's model, effort, and
permission mode. If the Chat has nothing after its active checkpoint to absorb,
the API refuses the command. A compaction command does not adopt held job
notices. Queue items remain pending during the compaction Run and follow the
ordinary queue-promotion rules when it completes.

During a live turn Run, `/compact` delivered as `steer` compacts at the next
step boundary; `interrupt` stops the in-flight step and compacts at that
boundary. The summary absorbs the closed reply through that boundary. The Run
continues from the checkpoint with a continue notice and the owner's current
request, without replaying absorbed history. If summary generation fails, the
command is settled and the Run continues without a checkpoint; the failure is
recorded on the reply. When a compaction absorbs the final answer and no other
deliverable item is pending, the Run completes without a continue notice. If a
message or notice item is also pending, the Run delivers it and stays live,
without a continue notice.

A live Run delivers the Chat's pending `steer` and `interrupt` items at two
points: the end of a model step, after its tool results, and the transaction
that would complete the Run, which finds them first and keeps the Run live
instead. The final-answer rule has one exception: when only `/compact` commands
are pending, the Run publishes its checkpoint and completes without a delivery
message or `run.delivered` event. The part of a Run that answers one user
message is a segment. One delivery transaction, in the Run-then-Chat lock
order, locks the Run row behind the current attempt and
`cancel_requested_at IS NULL` (a superseded or cancelled Run delivers
nothing), locks the Chat row, reads the pending items in `position` order,
closes the segment's reply as `completed`, publishes its usage as
`model.completed`, stores one user message holding the items' parts in order,
marks the items `delivered`, moves `runs.message_id` to the new message under
a fresh `active_attempt_id`, and appends `run.delivered`. It appends no
`run.started`. A crash before the commit leaves the items `pending`; a crash
after it leaves the delivered message as the Run's message. The API admits
`queue`, `steer`, and `interrupt`.

An `interrupt` item stops the current step instead of waiting for it. The
run-control listener aborts a per-model-call segment controller only while a
model request or a tool call is in flight, and only when the Run's
`active_attempt_id` is the attempt that segment runs; otherwise the item waits
for the step end or final answer, as a steer does. Each tool declares an
interrupt fate: `cancel` for `read_only` tools, `bash`, and every MCP tool,
`finish` for every other tool (`background` is reserved). The executor settles
each open call once, marked `stead.interrupted`: a call that never started as
`cancelled`, a `read_only` call as `cancelled`, `bash` under its cancellation
rules, and a sent MCP call as `outcome_unknown` with a recorded `native.result`.
It waits for `finish` calls, and for `bash` within its grace. The delivery
transaction then runs with cause `interrupt` and the stopped `bash` and MCP
calls in `stoppedCalls`; it closes the reply `aborted`, `complete: false`,
marked `interrupted`. The next segment's first dispatch authors an `interrupted`
notice, first among the items of the delivered message, from the
`run.delivered` payload. A reply that an interrupt closed replays its reasoning
only for parts with a later kept part, and a reasoning part the stop cut
(marked `providerMetadata.llame.interrupted`) never replays. Native admission
refuses a call whose attempt is no longer the Run's active attempt; so does a
Workspace binding, exit, detach, or worktree entry. A send with
`delivery: "interrupt"`, and a `PATCH` of a pending `steer` or `queue` item to
`interrupt`, sends the run-control `NOTIFY` in the same transaction when the
Chat has a live Run. The delivery's cause is `interrupt` whenever the stop cut
the step or an `interrupt` item is delivered at a step end or final answer; the
reply then closes `aborted` and the notice is authored. When the owner
withdraws the item after the stop and nothing else is pending, the Run goes on
with the same reply and no notice.

### 9.4 Run events

Run progress is an append-only event stream. Clients subscribe, reconnect, and replay; they do not own execution state. Tool activity and outcomes persist for history reconstruction.

The stream bridge writes a Run's events to the client as AG-UI events over SSE: the Chat is the thread and the Run is the run. It emits `RUN_STARTED` with the Run id when the stream subscribes, before any event poll, so Stop can cancel from acceptance; the stream ends at `RUN_FINISHED`, or at `RUN_ERROR` for a failed or expired Run. Stead's notices, reply metadata, and a delivery travel as `stead.*` `CUSTOM` events. See [`run-cancellation`](openspec/specs/run-cancellation/spec.md), which still names the stream this replaces.

Persisted event families currently cover Run lifecycle (`run.created`, `run.started`, terminal `run.*`), model activity (`model.requested`, `model.delta`, `model.completed`), `reasoning.delta`, tool activity (`tool.requested`, `tool.started`, `tool.completed`), `run.step_cap_reached`, and `run.delivered`, which records that a delivery moved the Run to a new user message (`messageId`, `deliveryIds`, `cause`, `stoppedCalls`, and the `attemptId` of the new segment).

`run_events` is installation-local execution and reconnect state. It is not a cross-node protocol, Personal Realm replication journal, portable synchronization cursor, or grant of authority to resume execution elsewhere.

`run.project_bound` records one Run's immutable Project selection, including a null selection. It is owner-only control metadata, not model output or told state. Owner SSE consumers accept it without an assistant text, reasoning, or tool chunk. Public projections, shared forks, exports, search, and system-only prompt receipts omit its payload.

### 9.5 Execution boundary

Every Chat message executes through pg-boss and `RunExecutionService`; there is no inline request-thread mode. A no-HTTP worker entrypoint ships, and worker profiles support co-located consumers. See [`durable-runs`](openspec/specs/durable-runs/spec.md), [`job-queue`](openspec/specs/job-queue/spec.md), and [docs/product/operator/scaling.md](docs/product/operator/scaling.md).

All current workers coordinate through the same installation's queue and database authority. The experimental remote Machine path is a tool-execution transport: a worker attaches to the box's `stead-machine` daemon over SSH and keeps execution authority for the Run; commands run as daemon jobs that outlive the connection. No Node Protocol, Node enrollment, tunneled or dial-out executor API, Workspace mount handoff, or cross-node execution-authority transfer ships.

`executeRun` returns one result whose `consumeStream()` drains every segment and resolves only when the Run is terminal. Each model client ORs the executor's `stopWhenExtra` condition into its own `stopWhen`; after a step's tool calls settle, the condition runs one owner-scoped query for a pending `steer` or `interrupt` item and for `cancel_requested_at`, so a cancellation that no signal delivered is found at the step end. A stop that this condition caused ends the model call, not the Run: the delivery transaction runs, and the delivered message starts a new attempt of the same Run in the same worker with no new claim. When the items are gone by then (the owner withdrew them), the executor sends another model request over the same reply. The step cap counts the steps of one segment, and the worker's wall-clock budget and execution ceiling count from the claim, so a delivery restarts neither. Every attempt, a crash retry included, reads the Run's current `message_id` from the Run row, not the message in the job. Recovery reads the current segment only: `hasMutation` and the reply finalizer's rebuild consider the events after the latest `run.delivered`, and the finalizer reaches the reply through the moved `message_id`, so an earlier segment's reply never changes. A cancellation recorded after a delivery and before the next segment's first request settles the Run `cancelled` and leaves the delivered message without a reply.

### 9.6 Queue delivery and recovery

Infrastructure failures retry under bounded queue policy; exhausted jobs dead-letter. Native queue heartbeat recovers dead workers, terminal Run writes are first-writer-wins, and failed enqueue cannot leave a Chat permanently blocked. Every cancel path (the Run's cancel request, Chat deletion, and a superseded Run) records the cancellation and sends `{runId, kind}` on the Postgres `stead_run_control` channel in the same transaction, delivered on commit. Each process that consumes `runs` listens on that channel, confirms the recorded cancellation in the Run owner's tenant scope before it aborts the Run it executes, and on every reconnect re-reads the Runs it executes, so a cancellation reaches an in-flight model request or tool call in a dedicated worker as in a co-located process, and a lost notification is still caught. See [`job-queue`](openspec/specs/job-queue/spec.md) and [`durable-runs`](openspec/specs/durable-runs/spec.md).

### 9.7 Immutable model context

Prompt preparation happens in the executing worker, per attempt, inside that attempt's transaction. The worker composes the attempt's admitted tool catalog and holds the declarations and availability manifest in memory only; each prepared attempt writes its own immutable, owner-scoped, system-only receipt carrying the rendered system prompt, its prompt source, and its prompt hash, and no attempt reuses another's receipt. Later configuration or catalog changes affect later attempts. Availability is disclosed at a fresh conversation or post-compaction epoch only when degraded, then only on observable changes against the availability record of the most recent prior dispatched Run, whatever that Run's outcome, or the record its own Run already stored when an earlier attempt dispatched; unchanged state is not repeated. Owners can inspect the attempt receipts through the Run API, while public shares, exports, and search exclude them. See [`system-prompt-receipts.ts`](apps/api/src/db/schema/system-prompt-receipts.ts), [`model-system-prompts`](openspec/specs/model-system-prompts/spec.md), and [`tool-calling`](openspec/specs/tool-calling/spec.md).

### 9.8 Context injection

Every server-authored contribution to a chat's model-visible conversation that is not part of the system prompt is a **context item** on one rail: a single `<system-reminder producer="…" form="…">` envelope carrying a one-line provenance statement no operator prompt can remove, rendered as its own text block inside the triggering user message, in a fixed producer precedence order that preserves emission order within a producer. An item authored between the model steps of one Run has no triggering user message to carry it: it is stored as a `data-context` part on that Run's assistant message immediately after the last tool part of the step whose results triggered it, and replayed as one user-role message directly after that tool result on every later step of the same Run. `producer` says who authored an item; `form` (`notice`, `snapshot`, `checkpoint`) says what kind of content it is. An unrecognized `form` is read as absent and an unrecognized `producer` renders nothing while still being stored, so an older reader degrades rather than rejecting a newer writer's part. That tolerance removes the rejection, not the deploy ordering: producer-aware workers still ship before any API authors that producer, because a worker that does not know one silently omits its item for the life of that Run. The `instructions` producer loads per-directory project instruction files — from the host filesystem, or from a Knowledge Space a `kb://` locator named, in which case each file is labelled and keyed by its locator — and sits after `workspace` in that precedence order (see [`instruction-files`](openspec/specs/instruction-files/spec.md)).

Project context binds at execution preparation, not message admission. Before the first model request, the worker resolves the Chat's current Project under the owner identity. It commits one versioned `run.project_bound` event in the same fenced transaction that writes the attempt context and `model.requested`. The event records the input selection, including a real null. Later attempts, segments, quota wakes, recovery, and compaction reuse it, and a new Run resolves current state again.

Selection is not told state. The `project` producer sits after `tool-availability` and before `workspace`. It compares its canonical rendering with its own latest text-bearing item in reconstructed context of the active compaction epoch, including a surviving in-Run item, and suppresses only equal text. A null selection with durable earlier Project context emits an absence snapshot. A never-filed Chat with no own item emits nothing. The compaction instruction excludes Project snapshots, and each replacement or absence item explicitly retires earlier Project guidance.

The item labels identity and description as data and instructions as additive owner guidance beside personalization. It grants no tool, permission, or Workspace navigation authority, and it is delivered independently of `read` eligibility. The owner's context display exposes the exact persisted text, while the system-only prompt receipt contains no Project context. An owner fork inherits copied items but no affiliation, so its next Run emits absence. Shared forks receive neither. Project metadata and instructions are model input shared with the configured provider, and editing or deleting a Project rewrites neither earlier stored items nor provider copies.

A segment is a new attempt: its own part collector, in-Run staging, and Run boundary. An in-Run item stays on the reply of the segment that authored it, and a later segment reads it as history.

The `prompt-imports` producer follows `skill-activation` in that order and carries, as one `notice` item before the owner's text, the results of the prompt markers (`@path`, `@"…"`, `@'…'`, ``@`…` ``, `@[label](path)`, `[label](path "import")`) read once through native `read` with system origin `prompt-import` before the Run's first model request. Each target is silently pre-evaluated by the `read` group, a denied one is audited and named only as not imported whether or not it exists, and the item is bounded (64 markers considered, 8 reads for admitted targets; a denied host or Knowledge target within that cap is audited without a read and does not count, 128 KiB, 30 s), third-party data that never nests, and reused rather than reread on retry (see [`prompt-imports`](docs/product/reference/prompt-imports.md)).

**Residency** decides whether a change re-renders the prompt or appends an item: an account of something that happened is rail-resident; a complete statement of state that changes less often than compaction is prefix-resident; one that changes more often is a frozen prefix baseline plus rail deltas, re-baked at compaction. A prefix change is silent to the model unless history was conditioned on the old value — assertional changes are announced, behavioral ones are not. Compaction is the single re-baseline boundary for the whole rail.

Reserved delimiters are neutralized on the user and tool rails so untrusted content cannot forge an item; assistant output deliberately is not, because a model does not treat its own prior turns as authoritative. Content copied from outside the Chat is not erasable through its source once written into a persisted message part. See [`context-injection`](openspec/specs/context-injection/spec.md), [`model-system-prompts`](openspec/specs/model-system-prompts/spec.md), [`tool-calling`](openspec/specs/tool-calling/spec.md), and [`chat-recency-digest`](openspec/specs/chat-recency-digest/spec.md).

## 13. Tools and integrations

The current Run loop interleaves model output with tool calls within an operator step cap. The code-owned tools include `search_conversations` for keyword and timeline discovery, native `read` for `chat://` collection, index, and message resources, the personal Knowledge readers, `web_search`, and the opt-in native file tools. Operators may also configure instance-scoped Streamable HTTP MCP servers through the restart-applied top-level `mcpServers` map. A tool's input schema may be declared as either Zod (code-authored) or JSON Schema (external sources), with ajv-backed dialect-aware validation; malformed or unsupported declarations refuse only that tool before it enters the attempt's admitted tool catalog.

Native `read` on an `http:` or `https:` locator and `web_search` are the only code-owned web tools; `model-hosted` search requests use only the referenced, operator-configured provider endpoint. Host `bash` retains the Stead process's network access. Other external network operations stay on the operator-configured MCP path, through the restart-applied top-level `mcpServers` map.

Remote ids are stable `mcp__<server>__<tool>` names. The loader offers `mcp__<server>__*` for every configured `mcpServers` entry and every exact id or namespace key present in `tools.permissions`; the last is how an operator opts in a Workspace-declared server. A tool whose `tools.permissions` value is `false`, or whose group rejects the whole tool, is not offered. Offering a tool is not an attestation about an operation's effects. MCP tools are classified `unverified`, and every call also requires an applicable `tools.permissions` group. Write, send, delete, execute, financial, and administrative MCP operations are permitted only when the tool is offered and a group allows the call. Two transports ship: remote Streamable HTTP, and local stdio servers Stead runs as child processes. Supported protocol revisions are the session-capable `2025-03-26`, `2025-06-18`, and `2025-11-25` on both; sessionless MCP `2026-07-28` and deprecated HTTP+SSE do not ship. A stdio child receives only its declared `env` over the MCP SDK's base allowlist — Stead's own environment is not passed through — and executes unsandboxed as the Stead user.

Each API or worker process eagerly owns independent clients and sessions for
each operator-configured server. Workspace MCP clients are separate per-Chat
clients keyed by `(chatId, canonical root, workspace generation)`; they never
enter the process-wide operator runtime. A bound Chat starts its matching
Workspace clients on entry or attempt start, stops stale generations at attempt
start, and stops them on exit, switch, detach, or shutdown; idle clients expire
after 30 minutes. Attempt composition layers the current Chat's Workspace
resolver over the operator resolver, so declarations, executors, call state,
and results remain Chat- and owner-isolated. Operator disconnect and discovery
failures withdraw only that server; operator turns never wait for remote
discovery or reconnect. `enter_workspace` and a bound Chat's attempt start
await initial Workspace server connect/discovery within the existing MCP
bounds before composing tools. A Workspace's servers resolve from its Machine,
the host Machine included, and interpolate against that Machine's own
environment, so a value only the hub defines never reaches them. Workers execute
only an exact
declaration-hash match against the attempt's admitted catalog. Configured
endpoints are operator-approved outbound data boundaries. Redirects are
disabled, while private endpoints are intentionally allowed for self-hosted
services. See [`mcp-tools`](openspec/specs/mcp-tools/spec.md) and
[docs/product/operator/mcp-tools.md](docs/product/operator/mcp-tools.md).

The worker records each native or MCP dispatch attempt before invoking it. On queue redelivery, a Run with any recorded native attempt or MCP dispatch fails as `outcome_unknown` instead of re-running its model loop; open calls settle from durable results where present, and no recorded operation is invoked again. A Run with no native or MCP attempt may restart its tool loop from the first step. The existing owner-scoped event log records native attempts before file changes and settles known results before continuation; client replay executes no filesystem operation.

### 13.5 Tool safety classification

Every tool declares one classification: `read_only`, `write_low_risk`, `write_high_risk`, `execute_code`, `external_send`, `financial_or_sensitive`, `admin`, or `unverified`. The runtime executes offered code-owned tools admitted by their exact capability gates; MCP tools are `unverified` and require an offered source plus an applicable `tools.permissions` group. Classification alone never grants execution. See [`tool-calling`](openspec/specs/tool-calling/spec.md).

### 13.6 Personal Knowledge reads

The code-owned `knowledge_search` tool is an code-owned
`read_only` tool; Knowledge file reads, edits, and writes are the `kb://`
locator of the native file tools (§13.7), not a separate Knowledge-owned
reader. `knowledge_read` is deleted, and no attempt admits it. The executing worker resolves
`knowledge_search` availability for the authenticated owner inside the attempt's
RLS transaction, without probing the API process filesystem. Workers resolve
the binding from trusted Run context, revalidate their local mount at
execution, and fail closed when it is unavailable. Tool declarations remain
static; no tenant mutates the registry.

Each `knowledge_search` passage carries a `locator`
(`kb://<space-id>/<path>:N-M`, one-based inclusive) that is directly a valid
`read` argument, in place of zero-based `offset`/`limit`.

Completed calls, bounded outputs, failures, and unavailable reasons use the
generic durable tool-event and message-part path, so replay and the browser show
the same Knowledge-relative attribution. Historical `knowledge_read` observations
render as recorded. See
[`knowledge-tools`](openspec/specs/knowledge-tools/spec.md),
[`tool-calling`](openspec/specs/tool-calling/spec.md), and the
[operator runbook](docs/product/operator/knowledge.md).

### 13.7 Native file execution

The scheme of `read`, `edit`, and `write`'s `path` argument selects authority.
An absolute path or a `file:` locator addresses the current Machine: the Workspace's Machine, or `machines.default` when no Workspace is bound. Reads stream bounded source windows, edits replace one exact unique current match, and writes create a new file or, when the caller sets
`replace: true`, replace an existing one's entire contents. Mutations on one
Machine are serialized by its daemon, including symlink aliases; other processes and
external editors are outside that guarantee. A `file://` or minimal `file:` URL is decoded to its absolute path before native dispatch; the decoded path is the canonical identity for permissions, Machine binding, and the result `path`, which is reported as a `machine://` locator. A
`kb://<space-id>/<path>[:selector]` locator instead resolves through the
trusted Run owner's current Knowledge Space access on every call, under RLS,
outside Machine authority. A `machine://<name><path>` locator resolves on a configured Machine through its `stead-machine` daemon, the host Machine included, and a bare path and `machine://<machines.local>/...` share one authority (see [docs/product/operator/machines.md](docs/product/operator/machines.md)). An `ssh://[user@]host[:port]/<path>[:selector]` locator reads a file or one directory level on a host the operator's SSH configuration reaches, without a Machine and with nothing installed on that host; it exists only when the instance configuration has a top-level `ssh` section, and without that section the scheme stays unknown. Its destination resolves locally through the SSH configuration before permission is evaluated, the group decides on the resolved locator `ssh://<user>@<hostname>:<port><path>`, and the connection uses exactly that user, hostname, and port under the generated safety block shared with Machines. A read transfers at most 1 MiB of UTF-8 text with the local selectors and result bound, or one level of a directory in the local listing form capped at 1,000 entries; a larger file, bytes outside UTF-8, and a FIFO, socket, or device are typed refusals, a missing path is `not_found`, and an unreadable one is the local `executor_unavailable` result. Missing prerequisites and refused connections are `ssh_unsupported_host` and `ssh_unavailable` with a reason. `edit` and `write` refuse an `ssh://` locator as `unsupported_operation`, `enter_workspace` refuses it, and no Workspace is ever bound to one. A `bash` call with an `ssh://` `cwd` runs its command with `bash -s` on that host as the login user, inside the directory the locator names, bounded like a local command; its `env` keys are identifiers and travel inside the script, an unenterable directory is refused before the command runs, and a session that ends after the command started is `outcome_unknown` and is never replayed (see [docs/product/operator/ssh.md](docs/product/operator/ssh.md)). A `projects://` locator reads the Run owner's Projects through the datastore with no executor or Workspace binding. The bare form lists active Projects, `archived` lists archived Projects, and `<uuid>` returns one Project with its literal instructions, linked repositories, and registered checkout locators. It is read-only, so `edit` and `write` refuse it as `unsupported_operation`. See [Project locators](docs/product/reference/locators/projects.md). The three tools are advertised
whenever they are offered; the loader omits every native tool when `machines.default`
is not configured. An absolute path fails closed with
`path_not_registered` when it lies outside the current Machine's registered
roots, and with `machine_unavailable` when that Machine is unreachable, while
`kb://`, skill, media, Project, and web locators still run. A `read` of an absolute path,
`kb://`, or `skill://` regular file whose leading bytes are a PNG, JPEG, GIF, or
WebP image decodes it without creating a media object and returns an image
result with its format, dimensions, and a display-only thumbnail instead of
text; its model variant is kept in the stored part and replayed under the epoch
media window by every later request of the epoch, until a compaction absorbs the
row. A regular file starting with `%PDF-` is validated in the bounded PDF child
without creating a media object and returns a PDF envelope with its page count
and byte size; its original is kept in the stored part the same way, and image
and PDF bytes share the epoch media window. One stored message keeps at most
29,360,128 bytes of retained base64; a read past that bound keeps its normal
result and records that the bound is exceeded, and each later request carries
the limit placeholder for it. Retained bytes never reach a client response, a
stream frame, model-facing text, or a queue job. Every selector on an image or
PDF is refused. `media://<id>` reads an image or PDF the Run owner uploaded
without a Machine and can replay it across attempts; it is read-only, takes no
selector, and another owner's id is `not_found`.

The native tools also expose `enter_workspace({ path, worktree? })` and
`exit_workspace({})` when both tools are offered and have their own permission
groups. Entry accepts an absolute path on the current Machine or a
`machine://` locator, evaluates the submitted spelling
before any filesystem probe, canonicalizes it, and independently evaluates the
canonical path; both must obtain an allow and avoid rejects. A successful entry
binds the Chat to that canonical root and its Machine across Runs until
exit, switch, or a failed preparation re-check. Preparation detaches on
Machine absence or mismatch, a missing/non-directory or moved root, current
permission rejection, or `enter_workspace` no longer being offered.
Relative native paths and Bash `cwd` values project lexically from the root,
preserving trailing separators; `..` may leave it, and an omitted Bash `cwd`
defaults to the root. With `worktree`, the call instead creates a git worktree of
the source clone `path` names — the main tree git reports — at
`<parent>/.stead-worktrees/<display name>/<slug>`, or under that main checkout's
`worktree_base`, on branch `stead/<name>` (or `<name>` when it holds a `/`), and
binds the new directory. The operator decides the submitted path, its canonical
form, the inspected main clone, and the canonical worktree directory before any
write; the Worktree checkout, its lease, any adopted repository and main checkout,
the recorded `worktree` attempt and its result, and the bound root commit in one
transaction, so a failure leaves the previous binding and generation unchanged.
When the source checkout has a `.worktreeinclude` file, the Machine daemon also
copies the ignored files it selects into the new worktree during creation, once,
under the creation deadline. Creation authorizes the copy, so the copy runs no
per-file `read` or `write` decision, and a failed copy keeps the directory and
binds nothing. See [Worktree creation authorizes environment
copying](docs/adr/2026-11-28-worktree-creation-authorizes-environment-copying.md).
The owner's repository catalog records repositories by normalized remote, the
checkouts where each exists on a Machine, and the leases that say which Chat
created a worktree. An owner removes a worktree through
`DELETE /api/v1/checkouts/:id/worktree`: ordinary removal keeps a worktree with
uncommitted or unpublished work, and `?force=true` discards it after an
explicit confirmation. Neither mode bypasses host policy, known active use, or
a Git lock, and deleting rows never deletes a directory. An expanded checkout
tree reads one bounded daemon inventory per main checkout
(see [`repositories`](openspec/specs/repositories/spec.md)). This is host-user
authority, not filesystem confinement.
Native `read`, `edit`, and `write` calls also load the touched directory's
`STEAD.md`/`AGENTS.md`/`CLAUDE.md` chain; each loaded instruction body can expand
same-store whole-file markers (`@path`, `@"…"`, `@'…'`, ``@`…` ``,
`@[label](path)`, or `[label](path "import")`) outside code. A bound Chat loads
its root's chain on
entry and on a later accepted turn when effective context no longer carries it,
as one `instructions` context item ordered after `workspace`
(see [`instruction-files`](openspec/specs/instruction-files/spec.md)).

A native `edit` or `write` records its attempt against the canonical locator and never binds the Run to a worker, so a retry on another worker that reaches the Machine reports `outcome_unknown` instead of running again. Host `bash` still writes the Run's existing `worker_id`, and a `kb://` call never binds or requires one. Native
and `kb://` mutation attempts and results share the owner-scoped event log,
recorded against the locator for `kb://`; an unsettled attempt never executes
again, and an unknown result aborts the model loop. Native files have no
Knowledge-specific size ceiling, and their output shares the common result
cap. See [native file behavior](openspec/specs/native-file-tools/spec.md)
and [operator setup](docs/product/operator/native-files.md).

### 13.8 System skill catalog

Operators publish reusable Agent Skills packages by configuring
`skills.directories`: ordered collection directories whose immediate child
directories are packages. Later sources override earlier ones by name, an
invalid winner masks that name rather than substituting an earlier body, and
the operator catalog scans only that configured list — no personal, bundled,
or remote source is discovered implicitly. Workspace sources are considered
only for a Chat while it is entered into a Workspace. Invocation controls
resolve first-present in `agents/stead.yaml`, `SKILL.md` frontmatter, then
`agents/openai.yaml` order, so a package is either proactively eligible or
manual-only.

While a Chat is entered into a Workspace, its effective skill sources append
`<root>/.claude/skills`, `<root>/.agents/skills`, and `<root>/.stead/skills`
after the configured operator sources; `.stead/skills` therefore has the
highest precedence. Workspace sources are read on the Workspace's Machine
through its daemon, the host Machine included, and that Machine's registered
roots bound them. These sources are scoped to that Chat and are trusted by
successful `enter_workspace` permission. Missing, unreadable, non-directory,
and over-limit Workspace sources contribute nothing, do not make operator
discovery unavailable, and do not count toward the 32-source operator bound.
The operator catalog endpoint remains operator-only, while the entered Chat's
`skill://` reads and skill-catalog notices use its effective sources.

The `read` tool accepts read-only `skill://` locators. A successful read
publishes the package's real absolute directory and the resolved file path,
because a skill's scripts and references are only usable once the model can turn
them into absolute tool arguments. Those paths are deliberately published to
authenticated owners. Knowledge backing paths are not published from
configuration, and process credentials are not published at all. An admitted
Project read returns the checkout locators its owner registered, even when one
equals a configured private path, without disclosing that equality. See
[Project locators](docs/product/reference/locators/projects.md).

The advertised set enters the prompt through the `skills` projection namespace
and is frozen per compaction epoch on the Chat row, so package edits and model
switches never re-render a bound prompt. Later turns announce added and removed
skills against the told state. Explicit `$skill` mentions in a user message load
before the first model request through the same permission admission a
model-initiated read passes, bounded by selection count, aggregate output, and
aggregate work.

Skills never widen authority: they cannot grant tools, expose server
credentials, mutate through a `skill://` locator, or reach another owner's
Knowledge. Tool eligibility alone decides availability, and operator skill
sources admit `read` without admitting absolute-path host authority. See
[agent skills](openspec/specs/agent-skills/spec.md) and
[operator setup](docs/product/operator/skills.md).

### 13.9 Managed bash contract

The API exposes the model-facing `bash` tool through the Rust Machine daemon's
`proc.bash`/`JobService` path when `bash` is offered and
`machines.default` is configured. The shared API contract and model-facing text
live in `apps/api/src/jobs/bash-contract.ts` (execution contract) and `apps/api/src/tools/bash-spill/bash-result.ts` (text). A command whose working directory
resolves on the process's `machines.local` Machine runs in the worker
as `bash -c` under that Machine's OS user. A `machine://` `cwd` naming another
Machine runs it through that Machine's daemon, and an `ssh://` `cwd` runs it on
that host, each under that host's login user and the shared bounds. Host `bash`
and its background jobs stay in the worker until background jobs run on every
Machine. This is
explicit Machine authority, not tenant isolation: the model cannot select the
Machine except through `cwd`, or select the network mode. The owner, not the model, selects the Run's
`default`, `read-only`, or `bypass` permission mode per send; that mode is never model-visible.
A future managed Sandbox adapter and a separate permission proposal may
strengthen isolation.

Before starting a command, the host records a durable `native.attempt` in the
Run event log and records a `native.result` after settlement. If a worker is
lost before the result is recorded, a Run claimed on another worker fails with
`outcome_unknown` before the command can execute again. The unknown outcome is
scoped to the issuing Run and does not create a permanent cross-Run fence. If
the process group is still observed alive, bash admission on that host is
temporarily quarantined: each refusal re-signals the group, and the quarantine
lifts once the group is observed empty. The process group is the proof boundary;
a descendant that calls `setsid` leaves it. The
[bash-execution spec](openspec/specs/bash-execution/spec.md) owns command
inputs, output handling, bounds, and result shapes.

The managed handle exposes output-activity subscriptions and bounded redacted
snapshots while its child runs. Incremental snapshots reuse only a safe prefix:
credential occurrences and Unicode surrogate pairs cannot cross the cached
boundary. Each stream keeps its own truncation flag, including a timeout result.
The worker's `BashJobRegistry` can promote a managed handle to a durable job.
Host `bash` with `async: true` starts a job immediately. Promotion reserves the Chat's artifact number and
stores the starting owner, Chat, Run, tool call, worker identity, pid, settings,
deadline, artifact permission, and captured output. The registry retains the
starting credential set and host-file decision after the tool context ends.
An unsuccessful promotion stops the command.
The projected working directory decides the target, so SSH and Machine calls
refuse background fields, including a Machine Workspace's omitted `cwd`.
An unlimited job needs `tools.jobs.allowUnlimited` (default false). Jobs keep
the starting model, effort, and permission mode and survive a terminal Run.
Owner API stops and Chat deletion record requests and notify the hosting worker;
its control listener and heartbeat confirm each request in the owner's scope
before stopping work. See [background jobs](docs/product/operator/background-jobs.md).

Output uses the executor's bounded, safely redacted snapshots: a trailing
credential prefix stays withheld until a later capture resolves it. New bytes
flush at 16 KiB or one second after the first unflushed byte, with no idle
writes. Settlement locks the Chat before the job, conditionally settles once,
and retries deadlocks and serialization failures. An output over 2,000
characters produces one whole-job artifact under the reserved number when
artifact reads are admitted. Its write and chunk deletion use a savepoint;
a failed artifact write leaves the settlement and stored increments intact.
Host files are materialized only after commit under the starting Run's policy.

The registry stops jobs at `tools.jobs.maxSeconds` from command start (default
7,200; integer at least 60). A proven stop is `timed_out`; unproved process-group
termination is `lost`. Natural exits map to `succeeded` or `failed`, with a
nonzero code or terminating signal recorded. The non-global worker shutdown
provider refuses commands and promotions, stops hosted work, and stores its
output as `cancelled` / `worker` (or `lost` without proof) before the global
queue module is destroyed. Winning settlements create one pending notice,
including lost-on-touch settlement. A live Run receives pending notices at its
next ordered boundary with steer and interrupt items; only that executing Run
receives the signal. Stop-result consumption and exact restoration are atomic
with persistence. An eligible settlement on an idle, unarchived Chat whose
latest Run completed creates a host trigger, Run, notice attachments, and first
queue job in the same transaction. The first pending notice supplies settings;
invalid settings leave notices pending. Lost and cancelled jobs start no Run.
Owner send, promotion, mode change, and follow-up admission adopt held notices;
an ending Run returns notices it never dispatched. The read-only `wait` tool
returns immediately for settled jobs or commits `awaiting_jobs` with its
checkpoint and deadline job before releasing the worker slot. Settlement,
steering, interruption, cancellation, or the durable deadline wakes that same
Run. The first claimed wake records its real wait result and consumes exactly
the listed settled-job notices in one fenced transaction. It preserves prior
steps in the collector, provider history, and stored reply; an ordinary retry
instead restarts a read-only segment or refuses native mutation replay as
`outcome_unknown`. Other job notices and owner items are delivered before the
resumed request. No open wait emits a synthetic SDK tool result. See
[job locators](docs/product/reference/locators/job.md#pending-notices),
[stop](docs/product/reference/tools/stop.md#behavior), and the
[operator boundary](docs/product/operator/background-jobs.md#runtime-boundary).

### 13.10 Tool registration

Built-in tools register through the API's internal tool SDK, the same way a
later plugin would. `features/` defines generic extension points, contributions,
and features; it imports no specific tool. A tool owns the points it consumes
and their contribution types; the tools runtime owns the tool point. Each
process entry installs the built-in features from `src/features.ts` once,
before configuration loads; install rejects duplicate ids, unknown dependencies,
and contributions a point's validator refuses, then freezes every point, and a
point read before install throws.

Core code (`runs/` and the tools runtime: runner, registry, admitted execution,
turn catalog, permissions) reaches a tool only through the `Tool` contract and
the installed points; it asks for a declared behaviour, never a tool's id or
module. `pnpm lint:boundaries` enforces this with `core-imports-no-tool`, whose
list of remaining edges only shrinks. The runner admits a tool's own call
through `admitCall` in `permissions/admit-call.ts`, and a call one tool makes on
another tool's authority is admitted as that tool's call through
`permissions/admit.ts` and recorded as derived. Why:
[Tools register through an internal SDK](docs/adr/2026-12-03-tools-register-through-an-internal-sdk.md);
remaining work: [#1489](https://github.com/usestead/stead/issues/1489).

The locator grammar (`src/locators/`: spelling, identity, path encoding, `file:`
alias, and the `machine://` grammar) owns `LOCATOR_IDENTITY_POINT`. It imports
no tool and no capability module; `read` owns only the reader point. Web reads
(`src/web/`: adapters, admission, address pinning, execution) are a capability
module that contributes the `http(s)://` identity and reader and owns
`WEB_ADAPTER_POINT`; without its feature `read` refuses those schemes as unknown.

The prompt renderer (`src/prompts/`) owns `PROMPT_SECTION_POINT`. A feature
contributes a prompt section: a root key, the item fields of each collection, an
optional tool id in `eligibleWhen`, and a `data` function. Boot validation reads
the installed sections at each validation, so the keys and item fields they
declare are known and an unknown root key still fails startup. A section
renders only while its tool is admitted for the attempt, and without
`eligibleWhen` it renders whenever its data exists. Install rejects a duplicate
key and a core key. Web search contributes `webSearch`, so Run code imports no
web search module.

## 14. Provider and model configuration

Installation Credentials use encrypted storage. Typed provider and header
references determine each Credential name and kind, and `credentialStore.keys`
encrypts and decrypts their payloads. An `openai-codex` provider requires a
stored login referenced by `credential`; operators use `credential:login`,
`credential:status`, and `credential:disconnect`. The store refreshes Codex
access tokens before expiry, while status never decrypts tokens. See
[`instance-config`](openspec/specs/instance-config/spec.md),
[`credential-store.md`](docs/product/operator/credential-store.md), and the
[Codex subscription guide](docs/product/operator/providers/codex-subscription.md).

Operators configure providers, models, defaults, secret references, and optional whole-file per-model system-prompt overrides in `stead.config.jsonc`. Omitted overrides use the packaged project default; invalid configured files fail startup rather than silently falling back. The optional `knowledge.root` is one absolute operator-owned process-local path; configuration loading validates its shape without probing the filesystem. The API exposes executable model metadata and routes opaque model ids without exposing host prompt paths. User BYOK does not ship. See [`instance-config`](openspec/specs/instance-config/spec.md), [`available-models`](openspec/specs/available-models/spec.md), and [`model-system-prompts`](openspec/specs/model-system-prompts/spec.md).

## 15. Knowledge

Each authenticated owner may self-service multiple personal Knowledge Spaces
beneath the operator-configured `knowledge.root`. PostgreSQL stores the
tenant-scoped owner linkage, a stable opaque logical ID, a non-unique display
name, and timestamps; Knowledge Markdown content and search state remain in
files. Stable IDs—not names—drive authorization, local binding, tool selection,
and attribution. The hosted binding derives one direct child from each ID and
never accepts a caller-selected binding path or alternate source. Chat search is
not a Knowledge Space.

The authenticated `/api/v1/knowledge-spaces` REST collection supports named
creation plus cursor-paginated list, retrieve, and rename operations. It exposes
no delete operation or owner, root, child path, source, or content field.
Provisioning creates and validates the generated stable-ID child before the
authority row commits; a database failure may leave an unauthoritative child,
which recovery does not delete or claim. The root is not probed while loading
configuration. A provisioning process needs write access to create children,
while every `runs` consumer needs read access to all children it may execute.
Missing or unusable mounts fail closed, with no fallback to another owner or
host path.

When configured and offered, `knowledge_search` remains callable even when
the owner has no current space. Every invocation resolves the owner's current
access under RLS. Search accepts an optional stable ID and an opaque live
cursor; without an ID it traverses every current space in deterministic
keyset pages under one shared operation budget. Search is a case-insensitive
literal scan of admitted Markdown, capped at 1 MiB per file, and returns
bounded passages, each with response-time space attribution, a
Knowledge-relative path, a one-based inclusive `locator`
(`kb://<space-id>/<path>:N-M`), and an excerpt. Matching lines in one file may
produce multiple passages; touching or overlapping context windows are merged
before the result limit is applied. The locator is directly a valid `read`
argument. A partial all-space search returns usable matches with
`complete: false` and bounded space-scoped warnings; a missing explicit ID,
zero inventory, total failure, invalid cursor, or global bound fails closed as
specified by `knowledge-tools`. The cursor is a live keyset continuation, not a
filesystem snapshot or revision receipt.

`kb://<space-id>/<path>[:selector]` resolves through the trusted Run owner's
current access on every call under RLS, outside Machine authority. An absent, removed, malformed, or other-owner
identifier returns `knowledge_space_not_found`; an unresolvable root or
stable-ID child returns `knowledge_space_unavailable`. `kb://` reads carry no
Markdown-only suffix rule and no 1 MiB size cap — a Space is a directory of
arbitrary files — and otherwise follow the native `read` selector, context,
and truncation contract from [`native-file-tools`](openspec/specs/native-file-tools/spec.md)
in full. `kb://<space-id>` and `kb://<space-id>/` list the Space through the
shipped directory listing; a bare `kb://` is `invalid_path`. Every successful
`kb://` read or listing carries the Space identifier, display name, locator,
and the closed untrusted-content notice, with content returned verbatim.
Search and read use the current bounded filesystem, including modified or
newly created files without a Git commit. New `kb://` results expose no
content hash, expected hash, revision, or host path. Historical
`knowledge_read` results retain their earlier hash-bearing shape and remain
immutable; the tool itself is deleted, and no attempt admits it.

Git history, versioned publication, accepted revisions, and synchronization are
not part of this capability. No Knowledge index or embedding projection,
heading-aware search, table of contents, generated synopsis, stable citation or
Git revision contract, OKF/OpenWiki behavior, management UI, upload/import flow,
delete lifecycle, portable resource schemes, Workspace, Sandbox, local Node, or
Personal Realm synchronization ships here.

The configured root and all child directories are trusted-writer-only. The
filesystem boundary rejects traversal and symlink components and opens final
files with `O_NOFOLLOW`. Path-based checks do not fully defend against a hostile
concurrent parent swap or hardlink race; future descriptor-relative containment
is required before supporting tenant-writable or synchronization-managed mounts,
which are unsupported by this MVP.

See [`knowledge-spaces`](openspec/specs/knowledge-spaces/spec.md),
[`knowledge-tools`](openspec/specs/knowledge-tools/spec.md), and the
[operator runbook](docs/product/operator/knowledge.md).

## 19. Channels

No external messaging channel ships.

### 19.2 External identity mapping

The §7.1 mapping is reusable by future channels, but it does not authorize delivery or resource access.

## 20. Memory and search

Chats, Runs, messages, and events form the episodic record. Hybrid chat search is a rebuildable projection used by the web UI and `search_conversations`. It indexes canonical human-authored user and ordinary assistant text, not model-switch metadata, system prompts, tool receipts, generated summaries, or checkpoint envelopes. Canonical model excerpts are coverage-gated and carry message-sequence plus logical-line coordinates emitted as `chat://` locators. Native `read` opens the owner's Chat collection, eligible message index, or exact stored message text with bounded selectors. Reads use current visible text and generic historical observation replay, not an old executor. Vector retrieval fuses a third cosine-scan leg with the existing FTS and trigram legs via RRF, with request-time query embedding bounded per surface and silent lexical fallback. Semantic facts and automatic injection do not ship. See [`chat-search`](openspec/specs/chat-search/spec.md), [`search-projection`](openspec/specs/search-projection/spec.md), and the [operator runbook](docs/product/operator/conversation-recall.md).

### 20.1 Authored personalization

Each user may author a `preferredName`, an `about`, and `responsePreferences`, gated by an `enabled` master switch (default on) and a `shareAccountIdentity` toggle (default off), rendered into that owner's system prompt per run through allowlisted per-user template paths. It is explicitly **authored, never inferred**: no field is derived from conversation content. Context precedence, highest first, is operator prompt and tool/safety constraints, then in-conversation instructions, then authored personalization, then any future inferred memory — only the top rung is structurally enforced, by the tool gate receiving no personalization input. See [`personalization`](openspec/specs/personalization/spec.md).

### 20.2 Owner-scoped memory settings

`shareRecentChats` is an owner-scoped setting on its own `memory` surface, **defaulting off**, read at bind time under a row lock so a withdrawal cannot lose a race with an accepted Run. It is deliberately **not** gated by `personalization.enabled`: that switch means "use my authored profile", and conversation-derived history is a separate consent decision with a different default. Enabling is retroactive over the owner's existing eligible Chats; disabling is not retroactive; deleting a Chat does not erase its disclosure from persisted context items or historical receipts in other Chats. All three are disclosed together in the API contract. See [`memory`](openspec/specs/memory/spec.md).

### 20.3 Chat recency digest

An opted-in Chat stores a bounded owner-scoped baseline and later changes as context items on its reminder rail. The shared Chat rows include title, `chat://` locator, activity date, message count, canonical Workspace root or `unbound`, and opening and latest visible-text excerpts of at most 100 Unicode code points each. The opening excerpt comes from the first user message; the latest excerpt can include assistant text. Digest content does not enter system prompts or tool descriptions. Later notices describe newly eligible Chats and corrections to already-announced pin or Workspace state. A checkpoint starts a new baseline epoch. Disabled compaction carries only the frozen baseline, without source reads or notices. Owners can inspect persisted item text in their Chat; system-only prompt receipts do not include it. Summary exclusion remains instruction-enforced, not structurally guaranteed. See [`chat-recency-digest`](openspec/specs/chat-recency-digest/spec.md).

## 22. Service ownership

### 22.0 Web and API boundary

`apps/api` owns HTTP APIs, authentication, execution services, and all PostgreSQL access. It is authoritative for opaque session authentication accepted through an HttpOnly cookie or bearer token. Proxy trust is disabled unless the operator opts in through `http.trustProxy`.

`apps/web` is a thin Next.js client. It has no database, chat backend, or BFF-owned domain state; it consumes `apps/api` over HTTP and streaming contracts.

The code-first OpenAPI document generated by `apps/api` owns the endpoint contract. `apps/web` commits portable, tag-split Orval Fetch bindings under `apps/web/lib/api/generated`; every generated endpoint requires an injected Fetch implementation so browser, optional-auth, and server policies remain explicit. All non-streaming web requests use these generated bindings. Feature services and TanStack Query keys, hooks, mutations, pagination, cache policy, and domain error mapping remain handwritten. Chat send, follow-up, and reconnect use AG-UI 1.0 events over SSE through handwritten Fetch transports and are excluded from the generated bindings. Their request bodies and replay-from-start reconnect are Stead-specific: these routes do not accept a stock AG-UI `RunAgentInput` or implement cursor-based SSE resume.

## 23. Technology constraints

### 23.1 Runtime stack

The product is TypeScript on Node.js: Next.js, NestJS, Drizzle, and pg-boss. The Machine daemon is Rust and serves a gRPC contract defined in `packages/machine-protocol/proto`; see [The Machine daemon is a Rust binary with a gRPC contract](docs/adr/2026-11-24-machine-daemon-is-rust-with-grpc-contract.md). A further backend language or parallel execution path requires an explicit architecture decision.

## 24. Storage and coordination

### 24.0.1 PostgreSQL coordination

PostgreSQL is the system of record for operational state and coordinates transactions, RLS, queues, locks, sessions, events, and lexical search. Search projections are rebuildable; identity and Run state are not.

No application-level Personal Realm synchronization or PostgreSQL physical/logical replication between autonomous user Nodes ships. The future portable resource contract in [VISION.md](VISION.md) does not weaken the current rule that `apps/api` and its PostgreSQL database own durable domain state.

Other storage must preserve the ownership and isolation boundaries in this file.

## 28. Model-input trust boundary

### 28.2 User and retrieved content

User messages, generated checkpoints, and tool or retrieval results are model input, not trusted authority. They cannot select tenant identity, top-level instructions, tool availability, or access scope. The executing worker's per-attempt composition is the sole system-prompt/tool-declaration authority. Stored system-role rows are excluded from replayed context. A persisted reasoning part and the provider metadata of a stored text or tool part replay only when their reply completed on the request's own model, or when an owner interrupt closed it on that model; a reply an interrupt closed replays no reasoning part the stop cut and no reasoning without a later kept part. All other parts replay unchanged. Tool observations replay through one projection in the conventional tool-call/tool-result representation, escape-proofed, with no replay budget — a checkpoint is the only boundary. See [`context-builder.ts`](apps/api/src/chats/context-builder.ts), [`run-execution.service.ts`](apps/api/src/runs/run-execution.service.ts), and [`tool-calling`](openspec/specs/tool-calling/spec.md).
