---
summary: "Index of operator runbooks: enabling tools, permissions, Knowledge, skills, MCP, providers, and scaling"
read_when:
  - you need to configure, restrict, deploy, or troubleshoot a Stead capability
---

# Operator

The instance configuration is `apps/api/stead.config.jsonc` (default; override
with `STEAD_CONFIG_PATH`). Without an override, whichever single
`stead.config.<ext>` exists there loads; more than one fails startup. Its format is chosen by the file extension: JSONC
(`.jsonc`/`.json`), YAML with anchors and merge keys (`.yaml`/`.yml`), or TOML
(`.toml`). It and every file it references are read when an API or
worker process starts, so a change applies only after every API and worker
process that accepts or executes Runs restarts on the same configuration. Pages
below state additional ordering where a change needs it.

The [threat model](../../architecture/threat-model.md) lists what the operator
is trusted with and the risks Stead accepts. Read its accepted risks before
you enable host tools, Machines, or Workspace MCP for several users.

## Tools and permissions

- [Native files](native-files.md): the host and default Machine, `read`, `edit`,
  `write`, `bash`, Workspace entry, and permission modes.
- [Background jobs](background-jobs.md): host async commands, lifetime and
  output limits, owner stop controls, and Machine daemon shutdown.
- [Repositories](repositories.md): the owner's repository catalog, checkout
  registration, worktree entry and its guarded removal, the host access
  policy it obeys, and row-only deletion.
- [Chat creation](chat-creation.md): `POST /api/v1/chats` and its resolution
  order, the closed Workspace status set and its codes, the creation lock and
  the resend rules, and the Chat's creation record.
- [Chat commands](chat-commands.md): the data fix a downgrade below the
  `/compact` focus release needs.
- [Machines](machines.md): the host entry and remote Machines, the
  `stead-machine` daemon, registered paths, permissions, and status.
- [SSH locators](ssh.md): experimental `ssh://` reads and bash working
  directories on external hosts, pinned keys, the included SSH configuration,
  and its threats.
- [Web reads](web-read.md): `http(s)://` reads, address pinning, and the web
  threat model.
- [Web adapters](web-adapters.md): the built-in adapters on by default, how to
  disable or configure them, and what an allowlist must admit.
- [Web search](web-search.md): Brave engine configuration, fallback chains,
  deadlines, permissions, and result-storage terms.
- [Tool-call permissions](tool-call-permissions.md): `tools.permissions`
  groups, clause matching, and the recommended policy.
- [Tool prompt templates](tool-prompts.md): replacing tool descriptions and
  reading prompt receipts.
- [MCP tools](mcp-tools.md): remote and stdio servers, Workspace MCP, and
  deployment.

## Context sources

- [Personal Knowledge](knowledge.md): `knowledge.root`, Knowledge Spaces, and
  mounts.
- [Skills](skills.md): `skills.directories`, package format, and catalog
  advertisement.
- [Conversation recall](conversation-recall.md): enabling Chat discovery with
  `search_conversations` and native `read` over `chat://` locators.

## Providers and deployment

- [Provider routing](providers/routing.md): shared accounts, per-model wire
  selection, and OpenCode Go and Zen examples.
- [Model request settings](providers/model-settings.md): `providerOptions`
  composition and reserved keys, `store: false`, `maxOutputTokens`, Anthropic
  thinking and caching defaults, and cache-write pricing.
- [Codex subscription](providers/codex-subscription.md): `openai-codex`.
- [Credential store](credential-store.md): installation keys, provider and
  header references, operator commands, key rotation, and recovery.
- [OpenCode Go](providers/opencode-go.md): `opencode-go`.
- [LiteLLM gateway](providers/litellm-gateway.md): `openai-completions`
  entries for vLLM-served models, token usage, and reasoning effort.
- [Decisions](decisions.md): the `system-one` provider type, the
  `decisionModels[]` catalogue, its routes, the per-tool `rerank` block, and
  what naming a model discloses.
- [Horizontal scaling](scaling.md): API and worker topology, worker profiles,
  and capacity.
- [Observability](observability.md): Sentry DSNs and environments per
  process, what is reported, traces across web, API, queue, and Machines,
  and the data sent.
- [Media store](media.md): owner images and PDFs in Postgres, ingest bounds,
  PDF parsing bounds, upload and fetch routes, the `sharp` native dependency,
  and the no-deletion gap.
