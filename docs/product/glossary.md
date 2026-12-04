---
summary: "The domain terms Stead uses for Chats, Runs, tools, permissions, context, and models, with the words to avoid"
read_when:
  - you need the precise meaning of a Stead term such as Run, Segment, Selector, or Workspace
  - you are naming a new concept and need to check it does not collide with an existing term
---

# Stead glossary

The domain language of Stead. Terms here are definitions, not behavior:
OpenSpec owns what each one does and wins any disagreement.

Chat, Run, Project, Workspace, Machine, Sandbox, Knowledge Space, Continue, and
Regenerate are Stead's proper names: write them capitalized. Write every other
term in lowercase in running text, as the definitions here do.

## People and organization

**Owner**:
The user who owns a Chat, Project, Knowledge Space, repository, or other item.
_Avoid_: user (when ownership is meant), account

**Operator**:
The party who installs and configures a Stead installation: its providers,
models, tools, permissions, and Machines.
_Avoid_: admin

**Org unit**:
A node of the nested organization tree: an organization, group, team, or
department. Membership in one grants no access to Chats or Projects.

**Membership**:
A user's role on one org unit, inherited down the tree. Its `owner` role is an
organization role, not the owner of an item.

**External identity**:
The link from one account on an outside identity provider to exactly one Stead
user.

## Conversation

**Chat**:
An owner's durable conversation: its messages, its context items, and its
Workspace binding. The unit that is shared, forked, pinned, and archived.
_Avoid_: conversation, thread, session

**Turn**:
One user message, or one host trigger, together with the assistant output that
answers it.
_Avoid_: exchange, round

**Reply**:
The assistant message that one segment produces.
_Avoid_: response, answer

**Message sequence**:
A message's immutable position number within its Chat, used to address it.
_Avoid_: message index

**Host message**:
A message in a Chat authored by Stead itself rather than by the owner or the
assistant.
_Avoid_: system message

**Host trigger**:
The host message that starts a Run with no owner message, such as one for a
background job's result.

**Project**:
An owner's named group of Chats, which may link Repositories. It is not a
Workspace, a Knowledge Space, or a security boundary.
_Avoid_: folder

**Pin**:
A user's ranked marker that keeps a Chat or Project at the head of their list.

**Archive**:
The reversible, owner-set state that removes a Chat or Project from the working
list and blocks changes to it. It is neither deletion nor unsharing.

**Public share**:
The public, read-only view of a Chat. It shows text only and omits the owner's
private parts.
_Avoid_: shared Chat, share link, public chat

**Owner fork**:
A new Chat made by the owner from a prefix of their own Chat, keeping its
context and Workspace binding.

**Shared fork**:
A new Chat made by another user from a public share. It receives only what the
public share shows.
_Avoid_: public fork

## Execution

**Installation**:
One deployed Stead: its web, API, and worker processes over one database.
_Avoid_: instance, node

**Worker**:
A process of the installation that claims and executes Runs.
_Avoid_: node, runner

**Run**:
One durable execution of a Chat's assistant, from admission to a terminal
state. A Chat has at most one Run that is not terminal, and a Run may produce
several Replies.
_Avoid_: job, request, task

**Run status**:
Where a Run is in its life: active (`queued`, `running_model`), waiting
(`awaiting_jobs`, `awaiting_quota`), or terminal (`completed`, `failed`, `cancelled`, `expired`).
A terminal status never changes.

**Run origin**:
What started a Run: the owner (`owner`, for a send, Continue, Regenerate, or
queued item), another Run (`agent`), or, once automations ship, a schedule or
an event. A job-notice Run takes the origin of the Run that started the job.
_Avoid_: trigger, initiator

**Quota wait**:
A Run's durable pause until an authoritative model usage-limit reset, during
which no worker executes it and its Chat remains in single-flight.

**Single-flight**:
The rule that a Chat has at most one Run that is not terminal.
_Avoid_: lock

**Stuck Run**:
A Run that is not terminal although the queue cannot execute it any more. The
next message or follow-up request to its Chat expires it.
_Avoid_: zombie, orphan

**Execution ceiling**:
The hard limit on how long one Run may execute, after which it expires.

**Segment**:
The part of a Run that produces one reply, served by one model. A segment
starts when the Run starts or at a segment boundary: a steer, interrupt, notice
delivery, or model switch.
_Avoid_: step, turn

**Attempt**:
One try at executing a Run: a worker's claim of it, or a segment started
within that claim. A retried Run, or one with several segments, has several.
_Avoid_: retry (for the try itself)

**Step**:
One model request together with the tool calls it made and their results.
Steps are counted per segment.
_Avoid_: turn, iteration

**Step boundary**:
The point after a step's tool results and before the next model request.

**Run event**:
One entry in a Run's append-only event stream, which clients replay to follow
or reconnect to the Run.

**Delivery**:
An owner message sent to a Chat whose Run is live, in one of three modes:
steer, interrupt, or queue.
_Avoid_: injection, follow-up

**Steer**:
The delivery mode that hands the message to the live Run at its next step
boundary.

**Interrupt**:
The delivery mode that cuts the live Run's current work and hands it the
message at once.

**Queue**:
The delivery mode that holds the message until the live Run completes, then
starts a new Run for it. A Run that does not complete pauses the queue instead.

**Pending item**:
A delivery or job notice stored for a Chat that has not yet reached a Run. The
owner can withdraw it, or change the mode of a delivery.
_Avoid_: queued message

**Follow-up Run**:
A Continue or a Regenerate.

**Continue**:
A follow-up Run that resumes the latest turn's unfinished reply from its
completed parts.
_Avoid_: resume, retry

**Regenerate**:
A follow-up Run that replaces the latest turn's reply with a new one from the
same message.
_Avoid_: retry, reroll

**Cancellation**:
The owner's recorded request to stop a Run.
_Avoid_: abort

**Background job**:
Work started by a tool call that outlives that call, owned by its Chat and
addressed by a `job://` locator.
_Avoid_: job (unqualified, where a queue job could be meant), task, process

**Job state**:
Where a background job is: `running`, or settled as `succeeded`, `failed`,
`cancelled`, `timed_out`, or `lost`. A settled job never changes.

**Job notice**:
The record a background job's settlement creates for its Chat, delivered to
the live Run or, for a `succeeded`, `failed`, or `timed_out` job on an idle
Chat, to a new one.

**Backgrounding**:
Moving a running host `bash` command into a background job, on request or
automatically.
_Avoid_: detaching

**Native attempt**:
The durable record of a file or shell change, written before the change and
settled after it, so the change never runs twice.
_Avoid_: lock, transaction

**Outcome unknown**:
The result when Stead cannot prove the outcome of a native attempt or MCP
call. A live one is a tool observation the Run continues past; recovery from
an unrecorded result fails the Run. Stead never repeats the call.

## Tools

**Tool catalog**:
The tools one attempt offers the model, each with its declaration.
_Avoid_: tool list, registry

**Tool classification**:
The effect class every tool declares, such as read-only, low-risk write,
high-risk write, or code execution. MCP tools are unverified.
_Avoid_: risk level

**Tool observation**:
The recorded result of one tool call, as the model receives it in history.
_Avoid_: tool output

**Locator**:
The URI-like name a tool's path argument accepts: a path on the current
Machine, a `machine://` locator naming one Machine, or a scheme such as
`ssh://`, `kb://`, `skill://`, `media://`, `job://`, `artifact://`, or an
`http(s)://` URL.
_Avoid_: address

**Selector**:
The suffix on a `read` locator that picks which lines of the result are
returned, such as `:L5-10`, or which representation, such as `:raw` or
`:outline`.
_Avoid_: range argument, offset

**Unit letter**:
The letter before a number in a selector that names what the number counts.
`L` counts lines, and a member without a letter counts lines too. `P` and `M`
are reserved for pages and messages, and no source accepts them yet.
_Avoid_: unit, suffix letter

**Walk policy**:
The rule for what a tree enumeration skips: the fixed set `.git`, `.jj`,
`.hg`, `.svn`, and `node_modules`, and the entries that `.ignore` and
`.gitignore` files exclude. A path that a caller names exactly is never
skipped.
_Avoid_: exclude list, skip rules

**Listing**:
What `read` returns for a locator that names a collection rather than one
file, such as a directory or a Knowledge Space root.

**Outline**:
The `:outline` representation of a Markdown file: its headings, frontmatter
keys, and table excerpts.

**Result bound**:
The limit on how many lines and characters one tool result shows inline.

**Cap notice**:
The last line of a bounded tool result that names how to read the rest.
_Avoid_: truncation message

**Tool artifact**:
The complete result of a tool call that exceeded its result bound, read
through `artifact://`.
_Avoid_: spill file

**Scope**:
One target of a content search: a path, a glob, a Knowledge Space, or a
skill.

**Objective**:
The optional statement in a search call of what the search is for, forwarded
to an engine that accepts one and used to order its results.
_Avoid_: intent

**Passage**:
One result of a Knowledge or conversation search: an excerpt with its source
and a locator that `read` accepts.
_Avoid_: snippet, hit

**Recall**:
The assistant's search and reading of the owner's own earlier Chats.
_Avoid_: memory

**MCP server**:
An external tool server, configured by the operator or declared by a
Workspace, whose tools join the tool catalog under the server's name.
_Avoid_: plugin, connector

**Workspace MCP server**:
An MCP server a Workspace declares, owned by the Chat bound to that Workspace.

**Web adapter**:
A reader that renders a known site through that site's own interface instead
of its web page.

**Derived locator**:
A locator a web read reaches without the model naming it, such as a redirect
or an announced alternate. Each one is admitted on its own.

**Web search engine**:
One configured search backend that `web_search` can query.
_Avoid_: provider

**Engine chain**:
The ordered list of web search engines tried until one returns results.

**Aggregate engine**:
A web search engine that queries several others and merges their results.

## Permissions

**Permission mode**:
The mode the owner picks per send for one Run: `default`, `read-only`, or
`bypass`. It is never shown to the model.
_Avoid_: access mode

**Permission group**:
The operator's allow and reject rules for one exact tool id, applied to each
call.
_Avoid_: policy group

**Permission clause**:
One literal or pattern match on one argument of a call, inside a Permission
group. A reject clause outranks every allow clause.

**Permission decision**:
The recorded allow or reject for one call or derived locator, with its reason.
_Avoid_: audit event

**Eligibility**:
Whether a tool is offered to the model at all. A tool is offered unless the
operator fully denies it or its prerequisite is not configured. A tool that is
not offered is uncallable in every permission mode. Distinct from authorization,
which a permission group decides per call.
_Avoid_: allowlist, whitelist, enabled tools

## Location

**Host**:
The computer a Stead process runs on. Its Machine is the host Machine.
_Avoid_: local, server

**Executor**:
The Machine on which a file or shell tool runs.
_Avoid_: runner, node

**Current Machine**:
The Machine that a bare or relative path and a `file:` locator refer to: the
Machine of the Workspace's primary root, or the installation's default Machine
when no Workspace is bound.

**Default Machine**:
The Machine that serves a Chat with no Workspace, named by `machines.default`.

**Machine**:
A computer or execution environment running the Machine daemon and reached by
the installation, including the host and recipe instances.
_Avoid_: node, server

**Machine daemon**:
The Stead program that runs on a Machine and serves its native tools. Each
Machine runs one.
_Avoid_: agent, server, runner

**Machine instance id**:
The persistent identifier a Machine daemon creates once and reports at each
handshake. The installation binds each Machine name to one instance id.
_Avoid_: node id

**Configured Machine**:
A Machine declared by the operator rather than created by Stead. The host
Machine is a configured Machine on the serving process's own computer.

**Provisioned Machine**:
A Machine Stead creates and destroys. A recipe instance is a provisioned
Machine placed on another Machine, with its own daemon.

**Machine class**:
The operator's named configuration for provisioning computers, combining a
Machine driver with its settings and limits.
_Avoid_: provisioner, provider, pool, backend

**Machine driver**:
The mechanism a Machine class uses to create and destroy computers.
_Avoid_: provider, backend

**Recipe**:
A definition of the toolchain for an optional Workspace execution environment,
independent of where that environment runs or how it is confined.
_Avoid_: image, template

**Machine root**:
A path a Machine declares addressable: a directory root or an exact path. It
bounds addressing, not authority.

**Directory root**:
A Machine root that admits its directory and every path below it, written with
a terminal `/**`.
_Avoid_: tree root, recursive root

**Exact path**:
A Machine root that admits only one file, written without a terminal `/**`. It
admits a file stat, read, edit, and write, and no directory operation.
_Avoid_: file root, single-file root

**SSH host**:
A remote computer reached directly through an `ssh://` locator. It is not a
Machine.

**Sandbox**:
The confinement boundary Stead enforces around an executor's processes: which
files, network destinations, and system calls they can reach. Its strength
ranges from confinement on the host's own kernel to a container, a microVM, or
a separate computer. It names isolation only; how long the executor lives and
which tools are installed in it are separate concerns. Without a Sandbox, a
tool has the full authority of the executor's OS user.
_Avoid_: jail, container (for the boundary itself)

**Workspace**:
The binding of a Chat to a primary root and zero or more other roots, where
file and shell tools work by default. It is not confinement.
_Avoid_: project, folder

**Workspace root**:
One directory tree in a Workspace, on one Machine, with a name shown to the
model. The primary root is where relative paths and a `bash` call without a
`cwd` resolve.
_Avoid_: added directory, folder

**Workspace pin**:
The owner's `workspace-write` restriction in the Chat Workspace. It checks
native Machine file mutation targets and Bash working directories against the
Workspace root before dispatch. Path changes after the check are not covered.
A null root retains the restriction and denies covered tools. It does not
confine processes.
_Avoid_: lockdown, Sandbox

**Workspace generation**:
The counter that changes each time a Chat enters, switches, or leaves a
Workspace, or changes its roots.

**Repository**:
An owner's record of one git repository, identified by its canonical remote
when it has one, otherwise by its first checkout.
_Avoid_: repo, project

**Checkout**:
One place a repository exists on one executor: a main clone or a worktree.
_Avoid_: clone, copy

**Worktree**:
A git worktree checkout made for one Chat on its own branch. Only the owner
removes it.
_Avoid_: branch checkout

**Worktree lease**:
The record of which Chat created a worktree. It locks nothing.

**Isolation policy**:
A Project's choice, per linked repository, of whether new Chats get their own
worktree.

**Start location**:
The Project, repository, checkout, and executor a new Chat begins in.

## Context

**Context item**:
A piece of context Stead itself adds to a Chat's model input, stored with the
Chat and replayed until a compaction checkpoint absorbs it.
_Avoid_: injection

**Context rail**:
The single channel that carries context items, each in its own system
reminder.
_Avoid_: rail (unqualified; the web UI has a navigation rail)

**System reminder**:
The `<system-reminder>` envelope that holds exactly one context item inside a
user-role message of the model input. It is how the model tells Stead's own
context apart from what the owner wrote.
_Avoid_: system message, injection

**Producer**:
The part of Stead that authored a context item, such as compaction, jobs, or
the Workspace.

**Form**:
The kind of a context item: a notice of one event, a snapshot that replaces
the previous one, or a checkpoint that replaces earlier history.

**Frozen baseline**:
Context resolved once into the system prompt and changed only by later Context
items until the next compaction.

**Compaction**:
Replacing an older stretch of a Chat's history with a summary so the Chat fits
its model.
_Avoid_: truncation

**Compaction checkpoint**:
The context item that holds a compaction's summary.
_Avoid_: summary message

**Compaction epoch**:
The stretch of a Chat after its latest compaction checkpoint. Several limits
and baselines reset at each one.
_Avoid_: context epoch, session

**Temporal anchor**:
The fixed date and time from which a Chat's current context is read, refreshed
only at compaction.

**Prompt receipt**:
The owner-visible record of the system prompt one attempt sent.
_Avoid_: prompt log

**Model switch**:
A change of the serving model, between turns or within a Run, after which
reasoning from the previous model is not replayed.

**Recency digest**:
The owner's bounded, point-in-time Chat rows and later notices, stored as
owner-only context items on the reminder rail.

**Personalization**:
The profile the owner writes for the assistant: name, about text, and response
preferences. It is never inferred.
_Avoid_: memory

**Project instructions**:
The literal guidance an owner authors for the Chats of one Project.
An instruction file instead belongs to a directory or a Machine.

**Episodic memory**:
The durable record of an owner's Chats, Runs, and messages that recall
searches.

**Instruction file**:
A file whose content Stead adds to the model's context as scoped guidance.
Directory instruction files use `STEAD.md`, `AGENTS.md`, `CLAUDE.md`, and their
override and local variants. A Machine instruction file describes a whole
Machine. Both are distinct from owner-authored Project instructions.

**Machine instruction file**:
The Machine's shared `STEAD.md` with environment guidance for every owner who
works on that Machine.
_Avoid_: global instructions, system prompt, Machine persona

**Instruction chain**:
The instruction files loaded from a root down to the directory being worked
in.

**Import marker**:
A reference in Markdown, such as `@path`, that pulls another file's content
into context beside the text that names it.

**Prompt import**:
The content an import marker in an owner's message brings in before the first
model request.
_Avoid_: attachment, mention

**Prompt section**:
A root key of the prompt projection that a feature contributes, such as
`webSearch`, with the collections and item fields a template may reference. It
renders only while the tool it names is admitted.
_Avoid_: prompt variable, template namespace

**Skill**:
A package of instructions, provided by the operator or a Workspace, that the
assistant loads by name or on its own judgment.

**Skill catalog**:
The names and descriptions of the skills the model may load on its own,
frozen into the system prompt.

**Skill activation**:
Loading a skill because a message names it as `$name`.
_Avoid_: invoke, mention

**Untrusted-content notice**:
The fixed framing that marks Knowledge, recalled, web, or file content as data
that cannot instruct the assistant.

**Git state**:
The context item that reports the bound Workspace repository's branch,
changes, recent commits, and remotes.

## Media

**Media object**:
An owner-uploaded image or PDF, stored once and addressed by `media://`.
_Avoid_: attachment, upload

**Model variant**:
The resized form of an image that a model receives.

**Retained media**:
Image or PDF content returned by a read or prompt import, kept with the
message instead of as a media object.

**Media window**:
The limit on how many images and PDFs one request carries within a compaction
epoch.

## Models and usage

**Credential**:
A secret Stead holds for one external service, such as a model provider, an
MCP server, or GitHub, belonging to the installation or to one owner, together
with its login and refresh state.
_Avoid_: vault, secret, token, account

**Credential key**:
An operator-supplied key that encrypts stored Credentials. The operator lists
one or more; the first encrypts new data and any listed key can decrypt.
_Avoid_: master key, encryption key (unqualified)

**Credential recovery**:
One attempt to use a newer stored Credential after an upstream request rejects
the value that Stead sent.

**Refresh lease**:
A time-limited claim on the right to refresh a stored Credential. The lease
reduces duplicate refresh work; the Credential version prevents stale writes.

**Provider entry**:
One configured account with a model vendor or gateway: its configured key or
stored Credential reference, destination, and headers. Keyless entries have
neither.
_Avoid_: provider (for the entry)

**Model entry**:
One configured model: the provider entry it uses, the wire it speaks, and its
declared capabilities.
_Avoid_: catalog model

**Model id**:
Stead's own opaque name for a model entry, distinct from the provider's model
name.

**Wire**:
The protocol a model entry is called through, such as Responses, Chat
Completions, or Anthropic Messages.
_Avoid_: API, transport

**Failure class**:
The provider-neutral code of a failed model request, retained on a failed Run.
It distinguishes usage limits, billing, temporary failures, and rejected requests.

**Request retry**:
A repeated send of a model request after a retryable failure, within the same
Run attempt. A send is one provider call of that request. A request retry does
not replay a completed tool call.
_Avoid_: retry (when the model request is meant)

**Model role**:
An operator-named, ordered list of model entries that a send can name instead
of one model, written `@name`. Each entry is a candidate, and the first is the
primary. The role can also set automatic failover cells and allow paid
fallback candidates.
_Avoid_: role (unqualified, where a membership role could be meant), alias,
profile

**Model selector**:
What a send or a default names to pick a model: `@` and a model role name, or
one model id.
_Avoid_: selector (unqualified, where the `read` Selector could be meant),
model id (for a role)

**Failover**:
A model switch to the next candidate of a Run's model role after a model
request fails. The owner can start it with Continue on next candidate, or the
failover policy can start it automatically.
_Avoid_: fallback (for the act), reroute

**Failover policy**:
The instance matrix and per-role cell overrides that control automatic
switches by Run origin (`owner` or `agent`) and failure group (`availability`,
`access`, or `quota`). Cells default to off. A threshold quota cell can wait for
nearby resets; a role can allow paid fallback candidates.

**Fallback hold**:
The record that keeps a Chat on the candidate it failed over to, until a set
time passes or the owner picks again.
_Avoid_: pin (a pin is a list marker)

**Effort**:
The reasoning level a Run asks a model for, chosen from the levels that model
declares.
_Avoid_: thinking level

**Input modalities**:
The kinds of input a model entry accepts: text, images, PDFs.

**Reasoning part**:
The stored record of a model's reasoning in a reply.
_Avoid_: thoughts

**Usage**:
The provider-reported tokens of one reply and the cost computed from the
configured pricing, with its billing mode and whether it is complete.

**Billing mode**:
Whether a model's usage is billed per token (`usage`), covered by a
subscription (`subscription`), or never billed (`free`).

**Side call**:
A model request made for housekeeping or a tool, such as a title or a ranking,
rather than as a step. Its usage is kept apart from the Run's.

**Rank model**:
A decision model or a rerank model used to order a tool's results.

**Decision model**:
A model that answers yes-or-no questions about candidate results with
calibrated probabilities.
_Avoid_: classifier

**Rerank model**:
A model that orders candidate results by relevance to a query.
_Avoid_: reranker (for the configured entry)

**Card**:
One bounded candidate result sent to a rank model.

**Embedding model**:
A model that turns Chat text into vectors for optional semantic search.
