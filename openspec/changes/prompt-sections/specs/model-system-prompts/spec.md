# Spec Delta

## MODIFIED Requirements

### Requirement: The current prompt projection remains explicit

The projection MUST admit only these paths: `model.id`, optional `model.name`, declared owner paths, temporal scalars, skill fields, contributed section fields, and conditional tool predicates. A contributed section field is a root key, a collection, or an item field that an installed feature declares. Preserve `webSearch` and `webSearch.engines` under tool-prompt-templates. An absent model name MUST render empty.

Both temporal scalars MUST remain unconditional. A bare `context` gate MUST fail startup. Model paths MUST resolve at boot. Owner and Chat values MUST resolve per attempt.

#### Scenario: Default prompt renders model id and name

- **WHEN** the selected model has an id and configured name
- **THEN** its receipt contains those rendered values

#### Scenario: Prompt references an absent model name

- **WHEN** the model omits its optional name
- **THEN** startup succeeds, its value is absent, and its conditional is false

#### Scenario: Prompt renders the temporal anchor

- **WHEN** a prompt references both temporal scalars
- **THEN** it renders the absolute timestamp, numeric UTC offset, and IANA timezone

#### Scenario: Temporal namespace is guarded as though it were optional

- **WHEN** a prompt checks the bare `context` namespace
- **THEN** startup rejects that construct without prompt contents

#### Scenario: Prompt references no temporal path

- **WHEN** a prompt omits both temporal scalars
- **THEN** the omitted anchor contributes no bytes

#### Scenario: Per-user paths survive boot unresolved

- **WHEN** a template references allowlisted owner paths
- **THEN** boot validates them without an owner lookup
- **AND** each attempt resolves the current values

#### Scenario: Prompt references an unknown root key

- **WHEN** a template references a root key that no core path and no installed feature declares
- **THEN** startup fails and names the construct

#### Scenario: Prompt references a contributed key

- **WHEN** an installed feature declares `webSearch` and a template references `webSearch.engines`
- **THEN** startup succeeds
- **AND** the key renders only while its tool is admitted

### Requirement: Template iteration stays bounded to declared fields

`each` MUST accept only an allowlisted collection. An allowlisted collection is `skills.entries` or a collection that an installed feature declares. `each` MUST reject scalars, gates, nested iteration, index and key variables, hash arguments, and block parameters. Item expressions MUST use declared fields only. Collections MUST NOT render as scalar values. `skills.entries` MUST expose only `name` and `description`, in code-point name order. A contributed collection MUST expose only the item fields that its feature declares. `skills.omitted` MUST be a non-iterable integer that is false at zero.

#### Scenario: Prompt iterates an allowlisted collection

- **WHEN** an `each` block selects `skills.entries` and its declared fields
- **THEN** one body renders per entry

#### Scenario: Iteration references an undeclared item field

- **WHEN** an iteration uses an undeclared field
- **THEN** startup rejects it without Chat disclosure

#### Scenario: Iteration is attempted over a non-collection

- **WHEN** `each` targets a scalar, gate, or unknown path
- **THEN** startup fails before any Run

#### Scenario: Iteration uses a forbidden escape construct

- **WHEN** a template uses nested iteration, index/key variables, hashes, or block parameters
- **THEN** startup rejects each construct

#### Scenario: Prompt iterates the skill catalog

- **WHEN** a template emits skill names and descriptions
- **THEN** entries follow code-point name order and descriptions receive tag neutralization

#### Scenario: A prompt gates an overflow line on the omitted count

- **WHEN** a template checks `skills.omitted`
- **THEN** the line appears only for a nonzero count
- **AND** iteration over that scalar fails

#### Scenario: A collection is emitted as a value

- **WHEN** a template emits `skills.entries` as a scalar
- **THEN** startup fails rather than stringify its structure

#### Scenario: Iteration references an undeclared contributed item field

- **WHEN** a template references `key` inside an `each` body over `webSearch.engines`
- **THEN** startup rejects the field and names the construct

### Requirement: Owner and skill gates remain independent and absent-safe

Absent or whitespace-only owner fields MUST be absent from the projection. Empty personalization MUST remove that gate. No owner content MUST remove `user`. No proactively admitted skill entry MUST remove `skills`.

Boot MUST probe independent `user`, `skills`, and contributed section gate combinations with a representative anchor. A probe that sets a contributed section MUST admit the tool of that section. Boot MUST reject every empty result. Tool predicates MUST follow tool-prompt-templates without an exhaustive membership probe.

#### Scenario: An entire skills section is gated on an admitted entry

- **WHEN** a template checks `skills`
- **THEN** its section appears only with admitted entries

#### Scenario: Boot records whether a template references the catalog

- **WHEN** worker boot validates a model template
- **THEN** turn preparation receives its skills-reference flag

#### Scenario: Skills gate is independent of the other gates

- **WHEN** a template becomes empty for only one owner/skills combination
- **THEN** boot detects that combination and rejects it

#### Scenario: Prompt references no per-user path

- **WHEN** a prompt has no owner expression
- **THEN** startup succeeds without personalization bytes

#### Scenario: Owner value absent at render time

- **WHEN** an owner field has no nonempty value
- **THEN** it remains absent, renders empty, and tests false

#### Scenario: An entire section is gated on the owner having any per-user context

- **WHEN** the owner supplies no profile or shared identity
- **THEN** the `user` section and its prose disappear

#### Scenario: Template renders non-empty without an owner

- **WHEN** a template becomes empty for an unpersonalized owner
- **THEN** boot rejects that empty combination

#### Scenario: Template is empty only for one gate combination

- **WHEN** one independent owner/skills combination yields empty text
- **THEN** the boot cross product rejects it

#### Scenario: Every boot probe carries an anchor

- **WHEN** boot probes the independent gates
- **THEN** each probe supplies a representative temporal anchor

#### Scenario: A template holds only a contributed section

- **WHEN** a template has one `{{#if webSearch}}` region and no other text
- **THEN** boot rejects it because the combination without `webSearch` renders empty

## ADDED Requirements

### Requirement: Features contribute prompt sections

A feature MUST contribute a prompt section with a root `key`, `itemFields` for each collection, and a `data` function. A section MUST render only while the tool in its `eligibleWhen` is admitted. A section without `eligibleWhen` MUST render when its `data` exists. Install MUST reject a duplicate `key` and a `key` that a core path uses.

#### Scenario: A section renders while its tool is admitted

- **WHEN** an attempt admits `web_search` and its `data` returns engines
- **THEN** a template region on `webSearch` renders for that attempt

#### Scenario: A section is absent while its tool is not admitted

- **WHEN** an attempt does not admit `web_search` and its `data` returns engines
- **THEN** a template region on `webSearch` renders empty for that attempt

#### Scenario: A section has no eligibility tool

- **WHEN** a section omits `eligibleWhen` and its `data` returns items
- **THEN** its region renders for each attempt

#### Scenario: Two sections use one key

- **WHEN** two features contribute a section with the key `webSearch`
- **THEN** install fails and names the key

#### Scenario: A section uses a core key

- **WHEN** a feature contributes a section with the key `user`
- **THEN** install fails and names the key

#### Scenario: A feature is not installed

- **WHEN** a process installs no feature that contributes `webSearch` and a template references it
- **THEN** startup fails because `webSearch` is an unknown key
- **AND** no other code in the prompt loader declares that key
