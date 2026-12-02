# owner-chat-forks

## Purpose

Allow an owner to create an independent conversation from a prefix of their own Chat that renders the same model-facing context as the source, without executing the copied turns or widening public disclosure.

## Requirements

### Requirement: The owner selects a durable prefix

The owner SHALL be able to fork their own Chat as a whole or through an inclusive user or assistant message. A whole-chat fork SHALL copy every durable message; an explicit anchor SHALL copy every user and assistant row at or below that anchor together with every `checkpoint` row whose absorbed-through sequence is at or below it. Run status SHALL NOT gate a fork, so a fork taken while a source Run is executing succeeds and copies the accepted user message. Such a fork SHALL NOT copy that Run's assistant message while it is still `running`, nor the partial output and in-Run context items stored on it. An explicit anchor naming an assistant message that is still `running` SHALL be rejected as not found. The source and its messages, `checkpoint` rows included, SHALL be read from one datastore snapshot and committed as one destination without a message-count cap. Forking SHALL NOT mutate the source. An absent source, foreign-owner source, or anchor outside the owned source Chat SHALL retain not-found behavior.

#### Scenario: Whole-chat fork during an in-flight Run

- **WHEN** `U1 A1` is complete and the source has accepted `U2` whose Run is still executing
- **THEN** the whole-chat fork contains `U1 A1 U2` and no Run
- **AND** the source Run's `running` reply to `U2`, with its partial output and stored in-Run items, is not copied
- **AND** the Run's later settlement writes only to the source

#### Scenario: An explicit anchor is inclusive

- **WHEN** the source history is `U1 A1 U2 A2` and the owner selects `U2`
- **THEN** the fork contains exactly `U1 A1 U2`
- **AND** it remains idle until the owner submits a new message

#### Scenario: An anchor naming a running reply is not found

- **WHEN** the source has accepted `U2` whose Run is still executing and the owner selects that Run's `running` reply to `U2` as the anchor
- **THEN** the fork is rejected as not found and no destination Chat is created
- **AND** the source is unchanged

### Requirement: Copied rows are literal

The fork SHALL copy message roles, parts, attachments, sender attribution, `createdAt`, and `usage` verbatim, allocating new message identities and dense sequences from 1 in copied order, and remapping `inReplyTo` to the copied rows. It SHALL NOT re-render, sanitize again, reorder, or re-budget inherited content, and SHALL NOT rewrite identifiers inside parts or usage; a copied assistant message keeps its original Run identifier as a value.

Copied usage is the price of the copied message and SHALL be retained. Fork creation SHALL create no usage of its own. Cross-Chat spend attribution is out of scope.

#### Scenario: Copied usage and timestamps are visible in the fork

- **WHEN** the owner views a copied assistant message in the fork
- **THEN** it shows the original usage and the original time
- **AND** its context receipt resolves through the original Run while that Run exists

### Requirement: The fork's Chat row carries the source's frozen context

The fork MUST copy source `createdAt` and the Chat-row skill baseline, told names, and re-bake marker. It MUST remap that marker to its copied checkpoint. If that checkpoint is absent, use the copied active checkpoint, or null without one. At an earlier anchor, copied skill told names MUST remain the source's current names.

Digest state MUST derive only from copied effective items. Source items after the anchor MUST NOT suppress disclosure in the fork. Copy a checkpoint companion whenever its selected checkpoint qualifies for the copied prefix. Remap the companion association to that copied checkpoint. The companion's higher storage sequence MUST NOT exclude it from its selected checkpoint pair.

A copied prefix MUST include its origin-associated imported baseline, even when that carrier has a higher storage sequence. Remap the origin association to the fork. An imported comparison notice MUST retain its original logical cutoff. Copy that notice only when the selected anchor includes that cutoff.

The fork MUST copy the source's current canonical Workspace root, executor identity, and generation, even at an earlier message anchor. It MUST NOT infer an older binding from history. It MUST NOT copy `workspace_told`, `workspace_told_from`, or the persisted detach reason. Its first accepted turn MUST narrate its current Workspace. Its first Run MUST recheck the copied binding before use.

Fork creation MUST NOT resolve new baselines, refresh the anchor, or emit a fork notice. Under identical continuation conditions, the inherited prefix MUST equal the source at the copied boundary. The first valid bound Run MUST start independent Workspace MCP clients without a source-client copy. The first turn MUST begin ordinary tool-availability and model-selection disclosure epochs.

#### Scenario: The first local turn renders the source's prefix

- **WHEN** the fork and its source receive identical new input under identical continuation conditions
- **THEN** their system prompts and inherited history are equal through the ordinary context builder and serializer
- **AND** no difference arises from the fork's storage identities or the time it was created

#### Scenario: The anchor precedes the checkpoint that re-baked a baseline

- **WHEN** the source's skill baseline was re-resolved at checkpoint row `C2` and the owner selects an anchor that copies only `C1`
- **THEN** the fork's skill marker names the copied `C1` message
- **AND** the fork's first turn reuses the copied baseline instead of resolving the live catalog

#### Scenario: Source has no baseline

- **WHEN** an owner forks a Chat that carries no digest or skill baseline
- **THEN** the fork carries none
- **AND** its first Run initializes them under the ordinary rules

#### Scenario: Workspace binding is copied and re-narrated

- **WHEN** an owner forks a Chat with an active Workspace binding, anchored at a message before the Workspace was entered
- **THEN** the fork carries the same canonical root, executor identity, and generation as the source
- **AND** the fork's first accepted turn narrates the current Workspace because no told-state was copied
- **AND** its first Run re-checks the binding and starts independent Workspace MCP clients rather than reusing the source Chat's clients

#### Scenario: A fork of a detached Chat stays unbound

- **WHEN** an owner forks a Chat with no Workspace pin whose binding was detached but whose history contains earlier Workspace narration
- **THEN** the fork has no Workspace binding and the copied narration does not restore one
- **AND** its first Run remains unbound unless a new successful `enter_workspace` call establishes a binding

### Requirement: Fork lifetime is independent and the shared path is unchanged

The destination MUST be a new private, unarchived Chat with the existing title-copy behavior. It MUST NOT inherit a Chat pin or Project membership. Fork creation MUST enqueue no Run. It MUST copy no Run, event, job, cancellation, worker, or native-effect state. An owner fork MUST copy the source Chat's current Workspace binding. That copy MUST include the canonical root, the bound executor identity, and the generation. An owner fork MUST copy the Chat Workspace pin, including when its root is null. The owner-fork binding copy MUST NOT include `workspace_told`, `workspace_told_from`, or the Workspace persisted detach reason. The fork MUST survive source deletion. Receipts for inherited turns resolve only while the original Run exists.

A fork MUST confer no tool authority. Tool calls in a fork MUST be evaluated exactly as in any Chat. The process's permission policy and the caller's identity at call time decide each call. Copied history, receipts, and tool results MUST NOT be read as approvals. No approval or permission state is copied, because none is stored per Chat or per Run.

The shared/public fork path MUST remain the public transcript projection. It MUST receive no `checkpoint` row, digest or skill baseline, usage, timestamp, creation time, Workspace binding, or Workspace pin.

#### Scenario: A visitor forks a public compacted Chat

- **WHEN** another user forks the source through the shared/public route
- **THEN** the copy contains only the public transcript projection
- **AND** it has no checkpoint row, baselines, usage, or copied creation time

#### Scenario: A fork calls a tool its source once used

- **WHEN** the owner continues a fork whose copied history contains a completed tool call
- **THEN** the new call is evaluated by the current process policy and the owner's identity
- **AND** the copied result grants nothing the current evaluation would deny

#### Scenario: An owner fork copies a Workspace pin

- **WHEN** an owner forks a Chat whose Workspace binding carries a Workspace pin
- **THEN** the fork carries the Workspace pin with the copied binding
- **AND** its first Run re-checks that pin under the copied Workspace

#### Scenario: A visitor forks a bound public Chat

- **WHEN** another user forks a public Chat whose source has an active Workspace binding
- **THEN** the shared/public copy is unbound and discloses no Workspace root
- **AND** it does not inherit the binding's executor identity, generation, `workspace_told`, `workspace_told_from`, or detach reason

### Requirement: Checkpoint rows are copied with the prefix

An owner fork SHALL copy every `checkpoint` row whose absorbed-through sequence is at or below the anchor as part of the ordinary message copy, keeping its stored parts, persisted checkpoint text, raw summary, and usage while allocating a new message identity. The copy SHALL NOT rebuild a checkpoint from a raw summary, re-render its stored text, or compact during copying, and a checkpoint row that fails the existing message write validation SHALL fail the whole fork.

#### Scenario: A checkpoint beyond the anchor is not copied

- **WHEN** the owner selects message 15 and the latest `checkpoint` row's absorbed-through sequence is 20
- **THEN** that checkpoint is not copied
- **AND** an earlier `checkpoint` row whose absorbed-through sequence is 10 is copied and is the fork's active checkpoint

### Requirement: A copied checkpoint absorbs what its source absorbed

Copied rows, checkpoint rows among them, SHALL take dense sequences from 1 in copied order as every other copied row does, so a copied checkpoint SHALL NOT preserve its source sequence. Its absorbed-through sequence SHALL be remapped onto the copied row it named, so that a copied checkpoint absorbs exactly what it absorbed in the source, and the fork's replay SHALL use the copied checkpoint followed by the copied rows after its absorbed-through sequence.

#### Scenario: A copied checkpoint absorbs the same rows

- **WHEN** an owner forks a Chat whose copied prefix contains a `checkpoint` row
  whose absorbed-through sequence named the source row at `N`
- **THEN** the fork holds a `checkpoint` row whose absorbed-through sequence names
  the copied row that came from `N`, not a row at sequence `N`
- **AND** its replayed checkpoint, retained rows, and absorbed-message count equal the source's

### Requirement: A shared or public fork receives no checkpoint row

A shared or public fork MUST copy user and assistant rows as text-only rows, and it MUST NOT copy
a `checkpoint` row. Each copied row MUST carry only the text parts of the source row. The fork
MUST omit owner `file` parts and their `media://` locators. The fork MUST NOT copy a user row
that has no text part. That rule covers a row whose only parts were `file` parts and a host message of
`background-jobs`. A copied row whose reply target was not copied MUST carry no reply target. The
fork MUST NOT create, copy, or reference a media object, so its owner gets no access to the
images of the source owner. An owner fork is not affected, and it copies `file` parts and host
messages as literal rows.

#### Scenario: A shared fork receives no checkpoint row

- **WHEN** another user forks a compacted Chat through the shared or public route
- **THEN** the copy holds only the public transcript projection
- **AND** it holds no `checkpoint` row and discloses no checkpoint text or raw summary

#### Scenario: A shared fork omits attachments

- **WHEN** another user forks a public Chat whose user message stores the text part `see this` and an owner `file` part
- **THEN** the copied user row holds exactly the text part `see this`
- **AND** no copied row holds a `file` part or a `media://` locator

#### Scenario: An image-only row is not copied into a shared fork

- **WHEN** the history of a public Chat is `U1 A1 U2 A2`, `U2` stores owner `file` parts and no text part, and another user forks it
- **THEN** the fork holds `U1 A1 A2` with dense sequences from 1
- **AND** the copy of `A2` carries no reply target

#### Scenario: A shared fork confers no access to the source owner's media

- **WHEN** another user forks a public Chat whose messages reference the media of the source owner
- **THEN** the fork creates, copies, and references no media object
- **AND** the media lookup of the fork owner finds nothing for each source media id

#### Scenario: An owner fork keeps attachments

- **WHEN** the owner forks their own Chat whose user message stores text and owner `file` parts
- **THEN** the copied row holds the same `file` parts in the same order with the same `media://` locators
- **AND** the fork creates and duplicates no media object

#### Scenario: A host message is not copied into a shared fork

- **WHEN** the history of a public Chat is `U1 A1 H A2`, `H` is a host message, and another user forks it
- **THEN** the fork holds `U1 A1 A2`, and the copy of `A2` carries no reply target
- **AND** no copied row holds job output

### Requirement: A fork copies the artifacts that its copied parts name

The fork MUST copy each artifact of the source Chat that a copied tool part
names, with the same locator. It MUST set the artifact counter of the fork to the
counter of the source. The copy MUST happen in the transaction that copies the
rows. The fork MUST NOT copy an artifact that no copied part names.

#### Scenario: A copied locator resolves in the fork

- **WHEN** the owner forks a Chat after a turn whose `grep` part names `artifact://grep-7`
- **THEN** `read("artifact://grep-7")` in the fork returns the same content
- **AND** the next artifact of the fork takes the number after the source counter

#### Scenario: A deleted source keeps the fork artifacts

- **WHEN** the owner deletes the source Chat after the fork
- **THEN** `artifact://grep-7` still reads in the fork

#### Scenario: An artifact after the prefix is not copied

- **WHEN** the source made `artifact://bash-9` in a turn after the selected prefix
- **THEN** the fork has no `artifact://bash-9`

#### Scenario: A shared fork copies no artifact

- **WHEN** another user forks the source through the shared or public route
- **THEN** the fork has no artifact, because it copies no tool part

#### Scenario: A part cannot copy an artifact of another Chat

- **WHEN** a copied tool part names `artifact://grep-9`, another Chat of the same owner has `artifact://grep-9`, and the source Chat has none
- **THEN** the fork copies no artifact for that locator

### Requirement: Forked digest state follows the copied effective prefix

An owner fork MUST copy digest item text literally with its selected prefix. It MUST derive disclosure from only those copied effective items. It MUST remap a digest companion association to the copied checkpoint. It MUST NOT copy digest columns or import source state after the anchor. A public or shared fork MUST receive no digest parts, comparison metadata, or Workspace affinity from them.

#### Scenario: An early anchor does not inherit later disclosure

- **WHEN** the source announces Chat B after the selected fork anchor
- **THEN** the fork has no comparison entry for B unless its copied prefix already disclosed B

#### Scenario: A copied companion stays next to its checkpoint

- **WHEN** a fork selects a checkpoint with a higher-sequence digest companion
- **THEN** the fork copies both and remaps their association
- **AND** replay places the unchanged companion text immediately after that checkpoint

#### Scenario: An origin baseline survives an anchored fork

- **WHEN** a Chat has no checkpoint and its imported baseline was appended after the selected message anchor
- **THEN** the fork copies that origin-associated baseline and remaps the association
- **AND** it excludes an imported comparison notice whose logical cutoff follows its anchor
