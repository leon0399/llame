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

The tool MUST apply the same case-sensitive `pattern` to paths relative to each scope. It MUST use the `grep` glob grammar for `*`, `?`, `**`, and percent-encoded literal wildcard characters. The pattern MUST NOT be absolute or contain an empty, `.` or `..` segment. The tool MUST refuse an unsupported operator before a filesystem probe.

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

The tool MUST use the scope admission model of `grep` with the `glob` permission group. It MUST evaluate the normalized directory scope before any filesystem probe. A rejection of any scope MUST reject the call before it walks any scope. The Machine root guard MUST still apply to every scope.

#### Scenario: A later denial prevents all walks

- **WHEN** the `glob` group rejects the second of two scopes
- **THEN** the call returns `permission_denied`
- **AND** neither scope is probed or walked

### Requirement: Each result is one admitted read locator

The tool MUST return only matching regular files and directories below a scope. It MUST check the `read` group on the canonical locator before disclosure. It MUST NOT disclose a refused path or its refusal count in a result, artifact, or rank request. It MUST emit each locator at most once. It MUST omit any entry that it cannot represent as a locator for the same entry.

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

### Requirement: An artifact preserves the collected result

The tool MUST use `limit` as an inline entry bound. If collected entries exceed the inline bound and storage is available, the tool MUST store all collected entries in a Chat-owned artifact. The inline result MUST show where to read the rest. If storage is unavailable, the tool MUST state that it omitted entries and MUST NOT provide a continuation locator.

#### Scenario: The artifact does not run the walk again

- **WHEN** five entries fit the scan budgets and `limit` is `2`
- **THEN** the inline result contains two entries and an artifact continuation
- **AND** the artifact contains the five entries from that call in the same order

### Requirement: Ranking changes order only

The tool MUST rank only when the result exceeds the inline bound and the operator configures a rank model. The rank request MUST use admitted names and entry kinds, not file contents. The pattern is the query and `objective` sets the goal when present. Ranking MUST preserve membership and walk status. If ranking fails, the tool MUST keep canonical order and report that ranking is unavailable.

#### Scenario: An objective changes the inline head

- **WHEN** a configured rank model puts a matching hardware directory first in a result that exceeds the inline bound
- **THEN** the directory appears first inline and in the artifact
- **AND** the result still contains the same set of locators

#### Scenario: A small result makes no rank request

- **WHEN** a rank model is configured and all matches fit inline
- **THEN** the tool returns canonical order and makes no rank request
