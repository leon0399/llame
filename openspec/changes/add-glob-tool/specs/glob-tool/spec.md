# glob-tool Specification

## Purpose

Find file and directory names on a Machine without a file content search. Return locators that a Run can pass to `read`.

## ADDED Requirements

### Requirement: Glob accepts one pattern for all scopes

`glob` MUST be read-only. It MUST accept a strict object with `pattern`, optional `scopes`, optional `limit`, and optional `objective`. `pattern` MUST be a string of 1 to 512 UTF-8 bytes. `scopes` MUST hold 1 to 16 non-empty strings when present. `limit` MUST be an integer from 1 to 20 and defaults to 20. `objective` MUST be a string of 1 to 2,000 UTF-16 code units when present. The tool MUST refuse invalid input before a filesystem probe.

#### Scenario: An unknown argument is refused

- **WHEN** a call sets `cursor` or `gitignore`
- **THEN** the tool returns `invalid_input`
- **AND** no filesystem probe occurs

### Requirement: A scope names one Machine directory

The tool MUST accept absolute paths, Workspace-relative paths, and `machine://` locators as literal directory scopes. It MUST use the same path projection as `grep`. A scope MUST NOT include a selector or glob operator. Without `scopes`, the tool MUST use the primary Workspace root. Without either, the tool MUST return `invalid_input`.

#### Scenario: A call defaults to the current Workspace

- **WHEN** the Workspace is `machine://build/srv/app` and the call only sets `pattern`
- **THEN** the tool uses `machine://build/srv/app` as its sole scope

#### Scenario: A Knowledge locator is not a scope

- **WHEN** a call sets a scope to `kb://<id>/notes`
- **THEN** the tool refuses the scope before a filesystem probe

### Requirement: The pattern matches paths relative to each scope

The tool MUST apply the same case-sensitive `pattern` to paths relative to each scope. It MUST use the `grep` operators `*`, `?`, and a full segment `**`. The tool MUST split on literal `/` before it decodes escapes. It MUST reject empty, `.` and `..` segments. It MUST reject unsupported operators and escapes as `invalid_input` before a filesystem probe.

#### Scenario: An escape cannot change path structure

- **WHEN** `pattern` contains `%2F` or `%2E%2E`
- **THEN** the tool returns `invalid_input` before a filesystem probe
- **AND** `%2A`, `%3F`, `%5B`, `%5D`, `%7B`, `%7D`, and `%25` instead name literal characters

#### Scenario: A segment glob is not recursive

- **WHEN** a scope holds `top.ts` and `src/deep.ts` and `pattern` is `*.ts`
- **THEN** the tool returns `top.ts` only
- **AND** `**/*.ts` returns both files

#### Scenario: One pattern applies to two directories

- **WHEN** the call sets `scopes` to `["packages/ui", "apps/web"]` and `pattern` to `**/button.tsx`
- **THEN** the tool finds `button.tsx` at any depth under either scope

### Requirement: The walk uses the Machine walk policy

The tool MUST apply the `walk-policy` capability to each scope. It MUST include hidden entries that the policy permits. It MUST NOT emit a discovered `.ignore` or `.gitignore` file. No part of `pattern` can make an entry an explicit scope. The walk MUST NOT follow a discovered symbolic link.

#### Scenario: A literal pattern prefix does not bypass ignores

- **WHEN** `.gitignore` excludes `dist/` and a call sets `pattern` to `dist/**/*.js`
- **THEN** the tool returns no path under `dist/`
- **AND** a call that names `dist/` as a permitted scope can find `app.js` in it

#### Scenario: A hidden file is a candidate

- **WHEN** a scope holds `.editorconfig` and `node_modules/pkg/app.js` and `pattern` is `**`
- **THEN** the tool can return `.editorconfig`
- **AND** it does not enter `node_modules`

### Requirement: The glob group admits every scope before the walk

The tool MUST use the scope admission model of `grep` with the `glob` permission group. It MUST evaluate the normalized directory scope before any filesystem probe. A rejection of any scope MUST reject the call before it walks any scope. The Machine root guard MUST still apply to every scope. The walk MUST NOT follow a symbolic link in the scope or its ancestors.

#### Scenario: An admitted alias cannot redirect the walk

- **WHEN** an admitted scope names a link to a different directory in the same registered root
- **THEN** the daemon does not walk the target

#### Scenario: A later denial prevents all walks

- **WHEN** the `glob` group rejects the second of two scopes
- **THEN** the call returns `permission_denied`
- **AND** neither scope is probed or walked

### Requirement: Each result is one admitted read locator

The tool MUST return only matching regular files and directories below a scope. It MUST check the `read` group on the canonical locator before disclosure. It MUST NOT disclose a refused path or its refusal count in a result, artifact, or rank request. It MUST emit each locator at most once. It MUST omit any entry that it cannot represent as a locator for the same entry. A subsequent directory listing MUST use the existing `read` contract.

#### Scenario: An encoded name keeps its identity

- **WHEN** a Machine directory contains a file whose literal name is `%2e%2e`
- **THEN** the result locator names that file, not its parent directory

#### Scenario: A directory match can be listed

- **WHEN** a scope holds `senseshift-firmware/` and `senseshift-notes.md` and `pattern` is `senseshift*`
- **THEN** the result identifies each entry as a directory or a file
- **AND** `read` of the directory locator lists that directory

#### Scenario: A read reject hides the result everywhere

- **WHEN** an admitted scope contains a matching file and directory that the `read` group rejects
- **THEN** neither path appears in the inline result, artifact, or rank request
- **AND** the model-facing result gives no refusal count

#### Scenario: Another Machine root is not addressable by a link

- **WHEN** a scope holds a link to a directory outside the registered Machine roots
- **THEN** the tool does not traverse the link or return the target

### Requirement: Walk bounds and inline bounds are independent

The tool MUST use finite time, entry, and result budgets across all scopes. It MUST report when a bound prevents it from finishing. An incomplete result with zero matches MUST NOT state that no match exists. The inline limit MUST NOT stop the walk. Canonical order MUST be scope order and depth-first byte order of entry names within each scope.

#### Scenario: A bound stops a walk with no matches

- **WHEN** the entry budget stops the walk before it finds a match
- **THEN** the result identifies the entry bound and states that the walk is incomplete

### Requirement: The result budget counts distinct admitted entries

The tool MUST count every examined entry against traversal work. Only distinct admitted locators MUST count against the result budget. A full result budget MUST NOT mark a walk incomplete unless another admitted locator does not fit.

#### Scenario: Refused paths do not consume the result budget

- **WHEN** the walk finds two refused paths before a permitted path and the result budget permits one entry
- **THEN** the tool returns the permitted path
- **AND** the walk can finish as complete

### Requirement: Only a valid terminal outcome can complete a walk

The tool MUST report a complete walk only after every scope provides exactly one valid terminal outcome with a successful stream close. A scope failure, unreadable subtree, or invalid Machine response MUST stop the walk. The tool MUST keep admitted results and report an incomplete walk. Diagnostics MUST NOT expose an unchecked path. An explicit Run cancellation follows the tool runtime's cancellation contract.

#### Scenario: The second Machine disconnects before its terminal response

- **WHEN** scope one returns matches and scope two disconnects before its terminal response
- **THEN** the tool retains matches that it admitted before the disconnect
- **AND** it reports the walk as incomplete
- **AND** it does not start scope three

#### Scenario: An unreadable subtree stops canonical visits

- **WHEN** the Machine cannot list `b/` and later paths hold matches
- **THEN** the tool preserves earlier results and emits no candidate after the failed visit
- **AND** it reports an incomplete walk without an unchecked path

### Requirement: An artifact preserves the collected result

The tool MUST use `limit` and a text bound for the inline result. If entries exceed either bound and storage is available, the tool MUST store all collected entries in a Chat-owned artifact. The inline result MUST show where to read the rest. If storage is unavailable, the tool MUST state that it omitted entries and MUST NOT provide a continuation locator.

#### Scenario: The artifact does not run the walk again

- **WHEN** five entries fit the scan budgets and `limit` is `2`
- **THEN** the inline result contains two entries and an artifact continuation
- **AND** the artifact contains the five entries from that call in the same order

#### Scenario: Long locators can exceed the inline text bound

- **WHEN** the match count is below `limit` and the result exceeds the inline text bound
- **THEN** the result uses an artifact continuation when storage is available
- **AND** the inline text bound does not make the walk incomplete

### Requirement: Ranking changes order only

The tool MUST rank only when the result exceeds the inline bound and the operator configures a rank model. The rank request MUST use admitted names and entry kinds, not file contents. The pattern is the query and `objective` sets the goal when present. Ranking MUST preserve membership and walk status. It MUST use the shared rank order for partial results. If ranking fails, the tool MUST keep canonical order and report that ranking is unavailable.

#### Scenario: An unavailable rank does not change order

- **WHEN** the rank model fails to return an order
- **THEN** the tool returns canonical order and reports ranking as unavailable

### Requirement: Ranking protects the full request

The tool MUST apply the installation's protected-value rules to names, pattern, and objective before it sends a rank request. If the tool cannot send the request safely, it MUST keep canonical order and report that ranking is unavailable.

#### Scenario: A protected value in the objective does not reach the rank model

- **WHEN** an overflowing result has a configured rank model and the objective contains a protected value
- **THEN** the tool does not send the protected value

### Requirement: One order applies to both result forms

The tool MUST use the same final order in the inline result and the artifact. The inline entries MUST be the longest prefix that fits after the tool reserves space for status and continuation. The prefix can hold zero entries.

#### Scenario: An objective changes the inline head

- **WHEN** a configured rank model puts a matching hardware directory first in a result that exceeds the inline bound
- **THEN** the directory appears first inline and in the artifact
- **AND** the result still contains the same set of locators

#### Scenario: A small result makes no rank request

- **WHEN** a rank model is configured and all matches fit inline
- **THEN** the tool returns canonical order and makes no rank request
