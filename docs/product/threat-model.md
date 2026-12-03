---
summary: "Stead's installation-wide threat model: assets, actors, trust boundaries, invariants, and accepted risks"
read_when:
  - you are deciding whether to enable host tools, Machines, or Workspace MCP for several users
  - you are checking whether a security report is in scope
  - you are reviewing a change that adds a trust boundary, an actor, or an accepted risk
---

# Threat model

This page owns Stead's installation-wide threat model: the assets, the actors,
the trust boundaries, the invariant each boundary keeps, and the risks Stead
accepts. A per-feature page owns the detail of one boundary, and this page
links to it. When this page and an owning page or OpenSpec capability
disagree, the owning source wins and this page is stale.
[SECURITY.md](../../SECURITY.md) owns how to report a vulnerability and
which reports are in scope.

A change that adds a trust boundary or an actor, or that weakens an invariant
here, updates this page in the same PR. [REVIEW_GUIDE.md](../../REVIEW_GUIDE.md#security)
makes that a blocking check.

## Deployment assumptions

- One installation is one deployment of web, API, and worker processes over
  one PostgreSQL database.
- The installation serves several users who do not trust each other. Tenant
  isolation between them is a security boundary. This is the main difference
  from single-operator harnesses such as OpenClaw, which declare users on one
  gateway out of scope.
- The operator is trusted. The operator installs Stead, writes the
  configuration file, and owns the host and every configured Machine.
- `apps/api` owns authentication and all PostgreSQL access. `apps/web` is a
  thin client with no database.

## Assets

| Asset              | What it covers                                                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------- |
| Owner data         | Chats, messages, Run events, Projects, Knowledge Spaces, media objects, personalization            |
| Credentials        | provider keys, stored logins, MCP and GitHub Credentials, Credential keys, resolved secret values  |
| Session tokens     | the opaque session secret in the cookie or bearer header                                           |
| Executor authority | the OS user of the host and of each Machine and SSH host: its files, environment, and network      |
| Operator policy    | the configuration file: tool allowlist, permission groups, permission modes, Machines, MCP servers |

## Actors

| Actor                     | Trust      | Can do                                                                                |
| ------------------------- | ---------- | ------------------------------------------------------------------------------------- |
| Operator                  | trusted    | everything the configuration and the host allow                                       |
| Owner                     | own data   | read and change their own items, and start Runs within operator policy                |
| Another user              | untrusted  | everything an owner can do, against their own items only                              |
| Unauthenticated visitor   | untrusted  | register, sign in, and read public shares                                             |
| The model                 | untrusted  | request any tool call in the tool catalog, with any arguments                         |
| Untrusted content         | untrusted  | web pages, files, Knowledge, recalled Chats, MCP results, repository text, job output |
| Repository in a Workspace | untrusted  | its `.mcp.json`, instruction files, and scripts run when an owner enters or uses it   |
| MCP server                | per server | its software is trusted as the operator installed it, and its output is not           |
| Model provider            | contracted | receives the full model input of each request it serves                               |
| Compromised Machine       | untrusted  | acts as its own OS user, and a remote Machine holds no hub Credentials                |

The model is not a trusted principal. Any content the model reads can steer
it. Stead therefore enforces every boundary below outside the model, and no
security claim rests on the model obeying an instruction.

## Trust boundaries

### Client to API

Identity comes only from the server-validated opaque session. Client input
and model arguments never select the acting user or tenant scope.

- The token is 32 random bytes. Stead stores only its SHA-256 hash.
- The cookie is `HttpOnly` and `SameSite=Lax`. CORS admits only the exact
  configured web origins, with credentials.
- Stead issues no CSRF token. It relies on `SameSite=Lax` and exact-origin
  CORS. A new state-changing `GET` route breaks that assumption.
- Proxy headers are ignored unless the operator sets `http.trustProxy`.
- Registration, sign-in, a status route, and public shares are the only
  unauthenticated routes. A public share shows text only and omits the
  owner's private parts.

Owned by [SPEC.md §6](../../SPEC.md#6-identity-and-ownership) and
[SPEC.md §22.0](../../SPEC.md#220-web-and-api-boundary).

### API to PostgreSQL

Tenant isolation is enforced in the datastore, and it fails closed.

- Every tenant table has row-level security with `ENABLE` and `FORCE`.
- Queries run with a transaction-local trusted user id. A query with no
  identity sees no tenant rows.
- The public-share read runs with an empty identity, so only select-only
  public-read policies match.
- Cross-tenant discovery functions are `SECURITY DEFINER` and run as
  `app_rls`. The rule is that they return only identifiers, timestamps, or
  counts. The `app` role never gets membership in `app_rls`.
- Org unit membership grants no access to Chats, Projects, tools, or
  Knowledge.

Owned by [apps/api/src/db/AGENTS.md](../../apps/api/src/db/AGENTS.md) and
[SPEC.md §7](../../SPEC.md#7-authorization-and-roles).

### Run to tools

The model can request any call. The gates below decide, in order, and a call
runs only when each gate that applies admits it.

1. The tool allowlist decides whether the tool is offered at all.
2. The tool classification of every tool is fixed. It never grants execution
   by itself.
3. The owner's permission mode for the Run applies. `read-only` admits reads
   and plain Workspace transitions only. `bypass` skips gate 4 and nothing
   else.
4. A permission group for the exact tool id must allow the call. A missing
   group rejects, and a reject clause outranks every allow clause.
5. The Workspace pin, when set, checks native mutation targets and the `bash`
   working directory.
6. The native attempt record makes sure a file or shell change never runs
   twice.

MCP tools are classified `unverified`. An MCP allowlist entry is eligibility,
not a statement about what the tool does.

Owned by [tool-call permissions](operator/tool-call-permissions.md),
[permission modes](reference/permission-modes.md), and the
[`workspace-pin`](../../openspec/specs/workspace-pin/spec.md) capability.

### Hub to Machine

The hub keeps the Run loop, Credentials, and the native attempt record. Only
tool execution crosses to a Machine.

- Machines exist only when the operator configures them.
- Each Machine name binds to one Machine instance id. A mismatch stops the
  operation. The binding catches misconfiguration, not impersonation.
- Registered paths bound which paths the model can address. They do not
  confine what a process can reach.
- The host Machine daemon gets only a base environment, so a Workspace
  declaration cannot read a worker-only variable by name.

Owned by [Machines](operator/machines.md#threats) and the
[`remote-machines`](../../openspec/specs/remote-machines/spec.md) and
[`machine-daemon`](../../openspec/specs/machine-daemon/spec.md) capabilities.

### Hub to SSH host

Stead's own SSH options win over the included configuration: a pinned host
key, strict checking, batch mode, and no agent unless the operator selects
one. Model-authored text never reaches an SSH option or the remote argument
list. It travels on standard input.

Owned by [SSH](operator/ssh.md#threats) and the
[`ssh-locator`](../../openspec/specs/ssh-locator/spec.md) capability.

### Hub to MCP server

An operator-configured MCP server is an operator-approved outbound data
boundary. A stdio server gets only its declared environment, and it runs as
the Stead OS user without a Sandbox. Redirects are refused. Private network
endpoints are allowed, so MCP is not a network control.

Entering a Workspace is the trust decision for its `.mcp.json`. Stead runs no
separate check per server.

Owned by [MCP tools](operator/mcp-tools.md#workspace-mcp) and the
[`mcp-tools`](../../openspec/specs/mcp-tools/spec.md) capability.

### Content to model context

User messages, checkpoints, and tool or retrieval results are model input.
They cannot select tenant identity, top-level instructions, tool availability,
or access scope.

- Each attempt composes the system prompt and tool declarations itself.
  Stored system-role rows never replay.
- Stead neutralizes its reserved delimiters on the user and tool rails, so
  content cannot forge a context item.
- Knowledge, recall, and recency digest results carry an untrusted-content
  notice. Web reads carry none, and the `read` tool description marks web
  content as untrusted. Machine file reads carry neither.
- Web reads judge every request at the address it dials and pin the
  connection to that address. The `read` permission group is the only network
  boundary for web reads.

Owned by [SPEC.md §28](../../SPEC.md#28-model-input-trust-boundary), the
[`context-injection`](../../openspec/specs/context-injection/spec.md)
capability, and [web reads](operator/web-read.md#threat-model).

### Credentials

- Stored Credentials are encrypted with AES-256-GCM. The associated data binds
  each ciphertext to its row, so a copied ciphertext does not decrypt.
- The first Credential key encrypts. Any listed key decrypts.
- A refresh lease lets one process exchange a refresh token at a time.
- Configured and stored secret values join a redaction set before Stead sends,
  logs, or stores output that could contain them.
- Stead never writes a resolved secret value into logs, errors, model
  context, receipts, or owner output itself. Tool output that prints one is
  redacted on a best-effort basis, as the accepted risks below say.

Owned by [Credential store](operator/credential-store.md), the
[`credential-store`](../../openspec/specs/credential-store/spec.md) and
[`instance-config`](../../openspec/specs/instance-config/spec.md)
capabilities, and
[bash output redaction](operator/native-files.md#credential-redaction-in-bash-output).

### Installation to model provider

Each configured provider receives the full model input of the requests it
serves: system prompt, messages, and tool results. When Sentry is configured,
it receives model traffic in full. Stead has no per-model privacy or consent
setting.

Owned by [observability](operator/observability.md#data-sent).

## Accepted risks

Stead does not defend against these today. Each one is a known gap, and a
report that only restates one is not a vulnerability. The owning page records
the detail.

- **No Sandbox ships.** `bash`, stdio MCP servers, and Workspace MCP servers
  run with the full authority of the executor's OS user, host included.
- **Users on one Machine share its OS user.** They can read and change each
  other's files, instructions, and MCP configuration on that Machine. One SSH
  identity is shared the same way.
- **`bypass` lets content steer every admitted tool.** A fetched page can lead
  the model into any call the tool catalog and the remaining gates admit.
- **`read-only` is not an egress control.** A web `read` or `web_search` can
  carry data out in a URL or a DNS name. `read-only` refuses every MCP tool,
  so MCP egress applies only in modes that admit MCP calls.
- **The Workspace pin does not confine processes.** It checks paths before
  dispatch only. A path change after the check, or a symlink, is outside it.
- **Entering a writable Workspace equals code execution.** Any tool that can
  write a repository's `.mcp.json` can start a server on the next entry.
- **The host daemon runs as the worker's OS user** unless the operator runs it
  as a separate user. It can read files and process environments that user
  can read.
- **Redaction is best-effort.** Short or low-entropy values, URL parts,
  escaped forms, and command arguments are not redacted.
- **Web address admission is not a network sandbox.** A public host that
  proxies to an internal service passes it. Host `bash` keeps the worker's
  network access.
- **No interactive approval ships.** A permission group allows or rejects. It
  never asks the owner.

## Combined risks

Some risks appear only when several accepted risks hold at once. Review a
configuration for these combinations, not only for each setting alone.

- **Shared Machine plus Workspace MCP.** Users who can enter Workspaces on one
  Machine can start each other's repository servers as that Machine's OS user.
- **`bypass` plus a writable Workspace.** Content the model reads can write a
  `.mcp.json` file, and the next Workspace entry starts it without a Sandbox.
- **Whole-tool `read` allow plus any secret in context.** A fetched page can
  ask the model to put the secret in a URL, and the read sends it out.
- **Host Machine as the worker's OS user plus `bash`.** A command can read
  the worker process environment and the files that user can read. That is
  where provider keys and Credential keys usually live.

## Prompt injection

Stead assumes that injected content can control the model. A prompt
injection is a vulnerability only when it crosses a boundary above: it reaches
another user's data, runs a tool call the gates should reject, or exposes a
secret Stead holds. An injection that makes the model misbehave within the
owner's own authority is a model-quality issue.

Prompt framing, such as the untrusted-content notice, lowers the success rate.
It is not enforcement, and no gate depends on it.
