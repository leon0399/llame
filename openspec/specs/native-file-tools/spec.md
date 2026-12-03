# native-file-tools

## Purpose

Provides one bounded native file interface for local coding and file-backed
Knowledge work, with exact edits, create-or-replace writes, selector-based
reads, and future source/type extensions behind one result shape.

Every permission-group evaluation this capability performs before opening a resource — a submitted or canonical local, `skill://`, `kb://`, or web locator, or a resolved web address — governs an attempt whose effective permission mode is `default`; a `bypass` attempt admits it without evaluating a permission group, as `tool-call-permissions` defines.

## Requirements

### Requirement: Native tools operate on absolute local regular files

The native `read`, `edit`, and `write` tools MUST accept absolute paths and equivalent `file:` locators. They MUST run each such call on the current Machine through its Machine daemon, with the OS authority of that Machine user. They MUST also accept `kb://` locators under the Knowledge locator requirement. `read` MUST also accept read-only skill locators under the Skill locator requirement and read-only web locators under the Web locator requirements.

When a Workspace is entered, the tools MUST also accept relative paths. They MUST resolve a relative path from the Workspace root with lexical path resolution like POSIX `path.posix.resolve`, and they MUST keep a trailing separator. The Machine daemon MUST receive exactly the projected absolute path, with that trailing separator. Projection MUST NOT resolve symbolic links. The OS follows symbolic links in the projected path as for any absolute path.

Here, a relative path does not start with `/`. It also has no `scheme:` prefix that the shared locator parser or the `file:` classifier knows. The classifier knows case-insensitive `scheme://` and `file:` forms. An unknown scheme MUST stay `invalid_path` and MUST NOT become a relative path. `..` can resolve outside the root. Without an entered Workspace, the tools MUST refuse a relative path with the existing `invalid_path` error.

The `file:` classifier MUST run before Workspace projection in native dispatch, so every valid `file:` locator is absolute and never resolves from the Workspace root. Scheme routing MUST occur before path resolution. `file:`, `kb://`, `skill://`, `http://`, and `https://` locators therefore stay under their own authority and never project from the Workspace root. A selector MUST stay with the path part and apply to the target that the path resolves to. The result of a Workspace-projected path MUST identify the canonical locator of the projected path.

A `file:` locator MUST accept `file://<authority><absolute-path>` and the RFC 8089 minimal form `file:<absolute-path>`. In these requirements, a `file:` locator means either form. One classifier MUST find a leading `file:` before other scheme parsing, and native dispatch and permission projection MUST both use it. A locator that starts with `file://` MUST always be the authority form.

The path of the minimal form MUST start with exactly one `/`. The classifier MUST compare `file` and `localhost` ASCII case-insensitively against the raw, undecoded text. In the `//` form, the authority is the text between `//` and the next `/`. The authority MUST be empty or `localhost`.

Authority validation MUST occur before the other refusals of the locator. A missing path after the authority MUST fail with `invalid_path`. An invalid `file:` locator MUST fail with `invalid_path` at dispatch, before any Machine contact. A valid `file:` locator then follows the absolute-path rules of this requirement.

Before the Machine operation, the classifier MUST decode each percent escape once to bytes. It MUST then decode the complete path strictly as UTF-8, without lexical `.` or `..` normalization. These MUST fail with `invalid_path` before filesystem access:

- a literal query, fragment, backslash, C0 control character, or DEL,
- a malformed or non-UTF-8 escape,
- a percent-encoded `/`, and a NUL.

A literal space, also a trailing space, MUST stay part of the POSIX path. A trailing selector after a valid `file:` locator MUST have the same meaning as after the decoded path. `%3A` MUST decode to `:` and then follow the selector rules for a path after the literal-path probe.

No escaped literal-colon form exists. `file:///C:/x` MUST mean `/C:/x`, and `file:///C|/x` MUST mean `/C|/x`, without drive handling. The tools MUST refuse `file://C:/x` and `file://C|/x` as other-host authorities. `file:///` MUST mean the POSIX root.

The scheme of the `path` argument MUST select the authority. No other argument or stored declaration field can select it. The API process MUST fetch a web locator through its own outbound HTTP, and the fetch MUST NOT need a Machine. `edit` and `write` MUST operate only on regular files.

Both MUST reject an `http://` or `https://` locator with `invalid_path` before any request. `read` MUST operate on regular files and directories. The Web locator requirements govern a web locator instead of the entry kind. Every other entry kind MUST fail.

A `read` that misses a regular file MUST offer bounded sibling-name suggestions from its existing parent directory. This applies on every scheme that resolves a directory on a Machine or in an installation resource. The suggestions MUST be names only, from one bounded directory read and bounded scoring work on the error path, with no work on success. A miss on an absolute or Workspace-projected path MUST follow a symbolic-link parent exactly as the read itself follows links.

A web locator MUST NOT give sibling suggestions, because a failed web read has no directory to list. The tools MUST accept a trailing path separator on a directory path. A trailing separator on any other target MUST fail as `not_found`. In a web locator, a trailing separator MUST stay part of the URL, and the tool MUST NOT read it as a directory request.

Only the path can select a Machine. A model argument MUST NOT select a different owner, tenant, permission mode, or remote authority. The candidate resolver MUST advertise `edit` and `write` whenever `tools.allowed` names them, as `tool-calling` states. `read` MUST be eligible for advertisement whenever `tools.allowed` names it. When the current Machine is unreachable, an absolute path or a valid `file:` locator on it MUST fail closed with `machine_unavailable`.

It MUST NOT resolve through Knowledge, another Machine, or the worker process. A path operation MUST target the current Machine of its attempt. A `kb://` or web operation MUST NOT need a Machine. A successful `file:` result MUST report the canonical `machine://` locator of the decoded path, not the submitted URL.

#### Scenario: Coding file is read by absolute path

- **WHEN** the model calls `read` with an existing absolute regular-file path and the current Machine is `devl`
- **THEN** the `devl` Machine daemon reads that file with the OS authority of its user
- **AND** the result identifies `machine://devl/<path>` and does not invent a Knowledge Space binding

#### Scenario: Absolute path without accepted native authority fails closed

- **WHEN** the process has a configured Knowledge root, the current Machine `devl` is unreachable, and the model calls `read` with an absolute path
- **THEN** the tool returns `machine_unavailable`
- **AND** it does not resolve the path through the Knowledge root, another Machine, or the worker process

#### Scenario: Missing or non-regular target fails

- **WHEN** `read`, `edit`, or `write` targets a missing entry, or a device, socket, FIFO, or other special entry
- **THEN** the tool returns a bounded structured error
- **AND** it does not follow a different path or use another Machine

#### Scenario: A missed read suggests sibling names

- **WHEN** `read` targets a missing regular file, named without a trailing separator, whose parent directory exists, on any scheme that resolves a directory
- **THEN** the `not_found` result also lists at most five plausible entry names from that directory
- **AND** each listed entry is a bare name without any path
- **AND** a miss with no plausible sibling, a trailing separator, or scoring work past its bound returns the bare `not_found`
- **AND** `edit` and `write` never produce the suggestion list

#### Scenario: A missed read under a missing parent says so

- **WHEN** `read` targets a path whose parent directory does not exist
- **THEN** the `not_found` result states that the parent directory is missing
- **AND** no entry of any other directory is listed

#### Scenario: Mutation on a directory fails

- **WHEN** `edit` or `write` targets an existing directory
- **THEN** the tool returns the `not_regular_file` error
- **AND** it does not create, rename, or modify any entry

#### Scenario: Trailing separator on a file fails

- **WHEN** `read` targets an existing regular file with a trailing path separator
- **THEN** the tool returns `not_found`
- **AND** it does not read the file

#### Scenario: Physical path is bound to one executor

- **WHEN** a later attempt of a Run on another worker reads the same absolute path in the same unbound Chat
- **THEN** the path resolves on the same current Machine, `machines.default`
- **AND** it never resolves on the computer of that worker unless that computer is the current Machine

#### Scenario: A web locator is read without host authority

- **WHEN** the current Machine is unreachable, `read` is allowlisted, and the model calls `read` with `https://example.test/guide`
- **THEN** the API process fetches the URL and returns the page content
- **AND** the read does not return `machine_unavailable` and uses no Machine, while an absolute path in the same Run returns `machine_unavailable`

#### Scenario: Mutation on a web locator fails before any request

- **WHEN** `edit` or `write` targets `https://example.test/guide`
- **THEN** the tool returns `invalid_path`
- **AND** no request is issued and no entry is created, renamed, or modified

#### Scenario: A failed web read suggests no siblings

- **WHEN** `read` targets `https://example.test/missing` and the server answers 404
- **THEN** the error names the status and lists no sibling names
- **AND** no directory is read to produce suggestions

#### Scenario: A file URL reads the host file

- **WHEN** the current Machine is the host Machine `devl`, the model calls `read` with `file:///tmp/guide.md`, and `/tmp/guide.md` is an existing regular file
- **THEN** the call and a call with `/tmp/guide.md` both use the `devl` Machine daemon and return the same file content and native read metadata
- **AND** the `path` of the file URL result is `machine://devl/tmp/guide.md`

#### Scenario: Localhost file authority is accepted

- **WHEN** the model calls `read` with `file://LOCALHOST/tmp/guide.md`
- **THEN** the tool reads `/tmp/guide.md` on the current Machine
- **AND** no other authority is contacted

#### Scenario: A file URL selector follows host selector rules

- **WHEN** the model calls `read` with `file:///tmp/guide.md:10-12`
- **THEN** the classifier decodes the file URL to `/tmp/guide.md` before native selector handling
- **AND** the result selects lines 10 through 12 with the same context, bounds, and range metadata as `/tmp/guide.md:10-12`

#### Scenario: A file URL mutation uses the host operation

- **WHEN** `edit` or `write` targets a valid `file:///tmp/guide.md` locator and the current Machine is the host Machine `devl`
- **THEN** the mutation runs through the `devl` Machine daemon with the same fencing, serialization, validation, and result semantics as the absolute path
- **AND** the result identifies `machine://devl/tmp/guide.md` rather than the submitted URL

#### Scenario: A remote file authority is refused before access

- **WHEN** `read`, `edit`, or `write` targets `file://other.example/tmp/guide.md`, `file://C:/x`, or `file://C|/x`
- **THEN** the tool returns `invalid_path` with `A file:// URL with a host other than localhost names another Machine. Use machine://<name>/<path> to reach a configured Machine.`
- **AND** it performs no filesystem probe, mutation, or network request

#### Scenario: Query or fragment on a file URL is refused

- **WHEN** `read`, `edit`, or `write` targets `file:///tmp/guide.md?version=1`, `file:///tmp/guide.md#section`, `file:///tmp/guide.md?`, or `file:///tmp/guide.md#`
- **THEN** the tool returns `invalid_path` before decoding or filesystem access
- **AND** it does not silently discard the query or fragment

#### Scenario: Encoded separator, NUL, or invalid UTF-8 is refused

- **WHEN** `read`, `edit`, or `write` targets a file URL that contains a percent-encoded `/`, NUL, or non-UTF-8 escape, such as `file:///tmp/a%2Fb`, `file:///tmp/a%00b`, or `file:///tmp/%FF`
- **THEN** the tool returns `invalid_path` before filesystem access
- **AND** it does not decode the spelling into a different path

#### Scenario: Unsafe literal file URL characters are refused

- **WHEN** a file URL contains a literal backslash, tab, line feed, carriage return, DEL, or another C0 control character
- **THEN** the tool returns `invalid_path` before decoding or filesystem access
- **AND** a literal trailing space stays accepted as part of the POSIX filename

#### Scenario: A file URL with no authority path is refused

- **WHEN** `read` targets `file://` or `file://localhost`
- **THEN** the tool returns `invalid_path`
- **AND** it does not read the root directory

#### Scenario: The file URL root is a directory

- **WHEN** `read` targets `file:///` and the current Machine is `devl`
- **THEN** the `devl` Machine daemon returns the root directory listing under the existing directory bounds
- **AND** the result identifies `machine://devl/`

#### Scenario: The minimal file URL form equals its host path

- **WHEN** the model calls `read` with `file:/tmp/guide.md`
- **THEN** it reads the same file and returns the same native metadata as `/tmp/guide.md`

#### Scenario: Workspace-relative local read resolves from the Workspace root

- **WHEN** the model reads `src/app.ts:2-4` with a Workspace entered at `machine://devl/work/project`
- **THEN** the `devl` Machine daemon reads `/work/project/src/app.ts` and applies selector `:2-4` to that file
- **AND** the result identifies `machine://devl/work/project/src/app.ts` as the path used

#### Scenario: Workspace-relative path may resolve outside the root

- **WHEN** the model reads `../shared/data.json` with a Workspace entered at `machine://devl/work/project`
- **THEN** the `devl` Machine daemon reads `/work/shared/data.json` when a registered root contains it
- **AND** the result identifies `machine://devl/work/shared/data.json` and the Workspace root is not a confinement boundary

#### Scenario: Workspace projection preserves a trailing separator

- **WHEN** the model reads `app.ts/` with a Workspace entered at `machine://devl/work/project`
- **THEN** lexical projection passes `/work/project/app.ts/` exactly to the `devl` Machine daemon
- **AND** the regular-file target returns `not_found` and is not read

#### Scenario: Unknown scheme is invalid

- **WHEN** the model calls `read` with `vault://notes/a.md` while a Workspace is entered
- **THEN** the tool returns `invalid_path`
- **AND** it does not treat the unknown-scheme value as a relative path or probe a file

#### Scenario: Relative local paths are refused without a Workspace

- **WHEN** no Workspace is entered and `read`, `edit`, or `write` receives a relative path
- **THEN** the tool returns the existing `invalid_path` error
- **AND** it does not read, create, or modify an entry

#### Scenario: A file alias ignores the entered Workspace root

- **WHEN** the model calls `read` with `file:///etc/passwd` while a Workspace is entered at `machine://devl/work/project`
- **THEN** the tool resolves `/etc/passwd` on `devl` as an absolute target
- **AND** it does not read `/work/project/etc/passwd`

#### Scenario: An invalid alias fails before executor availability

- **WHEN** the current Machine is unreachable and the model calls `read` with `file://other.example/x` or `file:///a?`
- **THEN** the tool returns `invalid_path`
- **AND** it does not contact a Machine and does not return `machine_unavailable`

#### Scenario: A file URL without an absolute path is invalid

- **WHEN** the model calls `read` with `file:x`
- **THEN** the tool returns `invalid_path`
- **AND** it does not treat `x` as a relative path or a filename

#### Scenario: POSIX drive syntax is an ordinary path

- **WHEN** the model calls `read` with `file:///C:/x` or `file:///C|/x` on a POSIX Machine
- **THEN** the target is `/C:/x` or `/C|/x`
- **AND** no Windows drive-letter interpretation is applied

#### Scenario: A decoded colon follows host selector rules

- **WHEN** the model calls `read` with `file:///tmp/notes%3A10-12`
- **THEN** `%3A` decodes to `:` and the literal-path probe runs on the current Machine before selector interpretation
- **AND** there is no escaped literal-colon spelling distinct from `/tmp/notes:10-12`

### Requirement: Skill locators provide live read-only package access

`read` SHALL accept `skill://<name>[:selector]` for a package's `SKILL.md`, `skill://<name>/<path>[:selector]` for supporting files, `skill://<name>/` for its directory, and `skill://` for the current bounded catalog. The catalog form SHALL support pagination through native directory range selectors, whose single range accepts the same members as any other read, `N-` and `-K` included, resolved against the catalog's entry count. Skill names SHALL follow the Agent Skills name grammar. Resource segments SHALL follow the Knowledge locator's once-only decoding, selector separation, size/depth, and traversal validation rules. Native directory/read/range/raw/truncation behavior SHALL apply except for the explicit catalog representation. `edit` and `write` SHALL reject skill locators as unsupported operations without effects.

The resolver SHALL re-evaluate the current winning package on each call through the catalog port. It SHALL take the current turn's explicit selection set as a parameter: a manual-only package's body or resource read SHALL return a bounded structured refusal naming explicit selection unless that set contains the package, and the catalog listing SHALL omit manual-only packages not in that set. The Run supplies the set derived from its triggering user message to every skill read it performs, model-initiated reads included; a caller with no turn context supplies an empty set. Symbolic links beneath a source or inside a package follow ordinary operating-system semantics as `agent-skills` specifies; the resolver SHALL NOT resolve, verify, or contain them for access. Missing/invalid packages, unsupported operations, and invalid resource paths SHALL return bounded structured errors. The resolver SHALL NOT read special files.

When a Workspace is entered, the resolver SHALL include live skill sources discovered beneath `<root>/.stead/skills`, `<root>/.agents/skills`, and `<root>/.claude/skills`. A missing, unreadable, non-directory, or over-limit Workspace skill directory SHALL contribute nothing and SHALL NOT make the operator catalog or discovery unavailable; Workspace sources SHALL NOT count toward the operator 32-source bound.

Results SHALL carry the logical locator, selected source, absolute `resolvedPath`, and absolute `skillDirectory`, both as discovered beneath the configured source rather than resolved real paths. A successful skill result SHALL carry an absolute real package directory in the field named `realSkillDirectory` when that directory differs from `skillDirectory`. The field SHALL be reserved before resource content exactly as the other envelope fields are; when the real directory cannot be resolved, the field SHALL be omitted and the read SHALL otherwise be unaffected. These discovered paths and, when present, `realSkillDirectory` SHALL be included in model-facing output and owner metadata. This rule applies to operator and Workspace skill sources. The `realSkillDirectory` field is disclosure-only: reads SHALL continue to open the discovered `resolvedPath`, package-relative references and script paths SHALL continue to resolve from the discovered `skillDirectory`, and the real directory SHALL neither replace those paths nor authorize access. The path instruction SHALL distinguish task-relative inputs and explicit `cwd` from package-relative paths; the tool SHALL NOT rewrite commands. The result bound SHALL reserve space for this envelope before truncating resource content; if the envelope cannot fit, the read SHALL fail with a bounded error. For Workspace sources, publication of `skillDirectory` and `resolvedPath` SHALL use the absolute paths discovered beneath `<root>/.stead/skills`, `<root>/.agents/skills`, or `<root>/.claude/skills`, rather than resolved real paths. Ordinary permission admission SHALL match a pure canonical projection of the submitted skill locator before any resource open: decode resource segments once, validate and re-encode through the shared locator grammar, and omit read selectors. It SHALL never substitute a physical path. Existing configured/default read rules SHALL apply to that projection, including credential-path rejects; no skill-specific permission bypass or duplicate deny list SHALL be introduced.

#### Scenario: Skill resource exposes the execution base

- **WHEN** the model reads `skill://pdf/scripts/extract.py` and the real package directory differs from the discovered `skillDirectory`
- **THEN** the result includes the current script content and model-visible discovered file and package paths, plus `realSkillDirectory` naming the real package directory
- **AND** no script executes during the read

#### Scenario: Skill root and directory differ

- **WHEN** the model reads `skill://pdf` and then `skill://pdf/`
- **THEN** the first reads `SKILL.md` and the second lists the package directory

#### Scenario: Raw root read returns the instructions verbatim

- **WHEN** the model reads `skill://pdf:raw`
- **THEN** the result carries the current `SKILL.md` bytes without line-number prefixes
- **AND** the skill result envelope with `skillDirectory` and `resolvedPath` is still present

#### Scenario: Manual-only package is not selected this turn

- **WHEN** a read targets `skill://review` and `review` is manual-only and absent from the turn's selection set
- **THEN** the read returns a bounded refusal naming explicit selection without opening the file
- **AND** `skill://` does not list `review`

#### Scenario: Special-file resource link fails

- **WHEN** a resource symlink resolves to a special file rather than a regular file or directory
- **THEN** the read fails `not_regular_file` without opening the target, because the followed target's kind is checked before any open

#### Scenario: Mutation is unsupported

- **WHEN** an edit or write targets `skill://pdf/SKILL.md`
- **THEN** it returns an unsupported-operation error without a mutation attempt or filesystem effect

#### Scenario: Workspace skill source publishes discovered paths

- **WHEN** the model reads `skill://pdf/scripts/extract.py` from a package discovered under `/work/project/.stead/skills/pdf` with a Workspace entered at `/work/project`, and the real package directory differs from the discovered `skillDirectory`
- **THEN** the result includes the script content, model-visible discovered `resolvedPath` and `skillDirectory`, and `realSkillDirectory` naming the real package directory
- **AND** no script executes during the read

### Requirement: Skill permission matching uses canonical resource identity

The same file permission rules SHALL inspect literal and encoded spellings of one skill resource as the same canonical locator before the resource is opened. Operator replacement policies SHALL retain their existing override semantics.

#### Scenario: Default credential rejects cover skill resources

- **WHEN** the built-in read policy is active and a call targets `skill://pdf/.env`, `skill://pdf/%2eenv:raw`, or `skill://pdf/.ssh/id_ed25519`
- **THEN** permission admission denies the read before any resource open
- **AND** an ordinary `skill://pdf/references/guide.md` is not rejected by those credential-path clauses

### Requirement: Read selectors and context are deterministic

`read` MUST accept one-based inclusive line members at the end of its locator. The five member
forms are `N`, `N-M`, `N+K`, `N-`, and `-K`. Each form can also carry the unit letter `L`, as the
unit-letter requirement states. A member MUST be accepted in each position that takes one. These
positions are a single member such as `:N-M` and a comma list under the multi-range requirement
below. They are also a `raw:` list and the one optional range after `outline` below. A `raw:` list MUST accept every member that a bare list
accepts, `N+K` included. `N-` is line `N` through the last line of the source. `-K` is the last `K`
lines of the source.

A `:<list>:raw` selector and the same list after `raw:` MUST be one read on every source. The shape
gate of each source MUST admit both spellings, and the canonical spelling is the `raw:` one. A host
or web split can find a final `:raw`. It MUST then take the colon segment before it as the list
only when that segment has the member-list shape. Any other segment MUST stay on the path. Thus
`notes:draft:raw` is the raw read of `notes:draft`, and `2024:10:raw` is line 10 of `2024`, read
raw. A literal file named `2024:10` is read raw only as `2024:10:raw:L1-N`.

`read` MUST also accept the `outline` representation member with at most one optional source
range: `:outline`, `:outline:N`, `:outline:N-M`, `:outline:N+K`, `:outline:N-`, or `:outline:-K`.
The representation requirements below govern it. A comma list after `outline` is outside the
grammar and MUST fail with `invalid_selector`. The tool MUST normalize a valid selector once to
internal zero-based ranges.

A final suffix can split off a locator that itself parses, and lie outside the grammar. That suffix
MUST fail with `invalid_selector`, with the shared refusal message. A path on a Machine and an
`ssh://` path are the exception. There, a suffix that is not a selector shape MUST stay on the
path. A selector shape is a suffix that the grammar admits, or a reserved-unit or misplaced-letter
member. On a source with an encoded spelling for a literal colon, the `%3A` spelling of
the same locator MUST follow the shared refusal message. These sources are a `kb://` or `skill://` resource path,
and web. A malformed locator part MUST stay `invalid_path`.

The tool MUST recognize a `scheme://` prefix before it splits a selector from the end. Thus it never
reads the colon of a scheme as a selector. For absolute paths, an existing literal path MUST take
precedence over the selector split. After that literal probe, the split MUST recognize the `:raw`
form first and the `:outline` form second. Each of these forms MUST also claim a line-and-column
suffix after it, which then fails. The split MUST then recognize the line-and-column suffix, and
then use the last-colon fallback.

A `kb://` path component MUST NOT contain `:`, so its split needs no probe. A `kb://` or
`skill://` selector MUST be a line form, the line-and-column suffix, or a `raw` or `outline` member. A web
locator MUST recognize the `:outline` form before its last-colon fallback. It MUST keep its path,
query, fragment, and port rules. A `path` that starts with a `scheme://` prefix MUST NOT be treated
as a relative or literal filename.

For a regular-file read, an ordinary single bounded range MUST include one source line before it
and one after it, when they exist. These context lines MUST appear in the same `content` block as
the requested lines.

The tool MUST resolve members against the count of the source before any of the shipped rules
apply. Those rules then apply to the resolved absolute ranges. `N-` resolves to `N..count`, and `-K`
resolves to `max(1, count-K+1)..count`. The count is one of these:

- the line count of a regular file on host, `file://`, `kb://`, or `skill://`,
- the rendered line count of a web document,
- the entry count of the requested level of a directory listing,
- the entry count of the skill catalog.

The tool MUST count the lines of a regular file before the ordinary read when a selector carries
an `N-` or `-K` member. It MUST count only after it admits the source and finds a regular file.
`requestedRange` and `requestedRanges` MUST report the resolved absolute lines. These are the
coordinates that this read observed, not a snapshot of the source.

A `-K` whose `K` is more than the count MUST resolve to `1..count`. `-0` MUST fail with
`invalid_selector`. An `N-` whose `N` is after the last line resolves to an empty member. On a
nonempty regular file or web render, that member MUST fail with `invalid_selector` when it is the
first requested start of the sorted members. When it is a later member, the tool MUST drop it before
merge and context expansion. Then it emits nothing, adds no context line, and appears in neither
`requestedRanges` nor `shownRanges`. A comma list whose members all resolve empty MUST fail as a
start after the last line on a nonempty regular file or web render.

On an empty regular file or web render, `-K` and `1-` MUST return the shipped empty result. The
start-after-EOF rule does not apply to a source with no last line at offset 0. Any other `N-` MUST
fail as a start after the last line when it is the first requested start of the sorted members.
Thus a comma list that starts at line 1, such as `:1-,2-`, returns empty plural ranges, as the
multi-range rule states. On a listing or the catalog, an `N-` after the end MUST return the empty
page that those sources return today. An empty listing or catalog MUST keep its empty page for every
member.

An ordinary ranged read of a `text/markdown` source MUST also start its `content` with the direct
ancestor heading lines. These are the headings of the first requested line of the passage. The ranged Markdown ancestor
requirement specifies them. For a single-range read, the result details MUST identify the requested
and shown ranges, the representation, the path, and the common truncation state.

For an `outline` result, `content` MUST hold verbatim source lines with the ordinary line-number
prefixes and no context lines. The Markdown outline requirements select these lines, not
contiguity. Its requested bounds are the source scope of the outline. Its shown bounds are the first
and last source lines that it emits.

Requested bounds MUST stay the normalized request also when the shown source ends earlier. Shown
bounds MUST describe only emitted source lines. An empty file MUST return null ranges. `nextOffset`
MUST identify the next requested source line. For a truncated outline, `nextOffset` MUST identify
the source line of the first omitted entry. A raw read MUST return the verbatim selected source
content without generated line prefixes, context expansion, or processors.

`:outline:raw` and `:raw:outline` are not representation members. Host and web MUST keep their raw
interpretation of `:outline:raw` as a path or URL that ends in `:outline`. Their split recognizes the final
`:raw` first and leaves `:outline` on the path. `kb://` and `skill://` split once at the first
colon, so they MUST return `invalid_selector` for `:outline:raw`. Every source MUST return
`invalid_selector` for `:raw:outline`, because its remainder is outside the grammar.

A directory read MUST apply a single-range selector to the listing entries under the directory
listing requirements, and MUST NOT add context lines. An outline request on a directory MUST fail
under the representation requirements. It MUST NOT reinterpret the listing text.

A read whose source is an image under the image read requirement, or whose locator is `media://`,
MUST take no selector. Any selector MUST fail with `invalid_selector` and the message
`An image or PDF is read without a selector.`, and the tool MUST decode no image. This includes
every range member, `:raw`, and `:outline`. An image has no line count. On a host, `file://`,
`kb://`, or `skill://` regular file, the image check on the first bytes MUST run first. It MUST run
before the line count that an `N-` or `-K` member requires. Thus the tool never counts an image. An image result
MUST carry no requested or shown range, `nextOffset`, or `truncated` field.

#### Scenario: Bounded read includes live adjacent lines

- **WHEN** the model reads lines 11 through 13 of a file with lines on both sides
- **THEN** content contains lines 10 through 14 in source order
- **AND** details identify requested range 11..13 and shown range 10..14

#### Scenario: Boundary range omits unavailable context

- **WHEN** a read starts at line 1 or ends at the last line of the file
- **THEN** it omits the unavailable context line before or after the range
- **AND** it does not make a blank source line

#### Scenario: Raw read is verbatim

- **WHEN** the model calls `read` with the `:raw` selector
- **THEN** the result contains the selected source bytes without line prefixes or generated helpers
- **AND** the common output bounds still apply, the shared 2,000-line read ceiling included

#### Scenario: Truncated result reports the shown range

- **WHEN** the common result limit stops the complete requested range and its context from a fit
- **THEN** the tool returns the ordinary truncation metadata and the content prefix that fits
- **AND** it does not claim that it observed the omitted lines

#### Scenario: Unknown scheme fails closed

- **WHEN** the model calls `read`, `edit`, or `write` with a path such as `vault://notes/a.md`
- **THEN** the tool returns `invalid_path`
- **AND** no file named `vault:` or `vault://notes/a.md` is read, created, or changed

#### Scenario: Directory range has no context lines

- **WHEN** the model reads a directory path with a range selector
- **THEN** content contains only the header line and the selected listing entries
- **AND** no entry outside the selected range is emitted

#### Scenario: Outline selector is recognized before the numeric fallback

- **WHEN** no file named `/docs/guide.md:outline:10-40` exists and the model reads `/docs/guide.md:outline:10-40`
- **THEN** the read is the outline of `/docs/guide.md`, scoped to source lines 10 through 40
- **AND** `/docs/guide.md:outline:raw` stays the shipped raw read of a path that ends in `:outline`
- **AND** `/docs/guide.md:outline:1,3` fails with `invalid_selector`

#### Scenario: A tail member reads the last lines of a file

- **WHEN** the model reads `:-20` of a 500-line file
- **THEN** the result requests lines 481 through 500, under the ordinary context, truncation, and `nextOffset` rules
- **AND** the same read written `:raw:-20` returns those twenty lines verbatim

#### Scenario: An open-ended member runs to the last line

- **WHEN** the model reads `:50-` of a 3,000-line file of short lines
- **THEN** the requested range is 50 through 3,000, not an open window
- **AND** the shared 2,000-line ceiling cuts the result, with the ordinary `nextOffset`

#### Scenario: A tail member larger than the file clips to the first line

- **WHEN** the model reads `:-50` of a 10-line file
- **THEN** the result requests lines 1 through 10, because `-K` resolves to `1..count` and does not fail

#### Scenario: A zero tail is refused

- **WHEN** the model reads `:-0`
- **THEN** the tool returns `invalid_selector` and does not open the source

#### Scenario: Both raw orders are the same read

- **WHEN** the model reads `guide.md:raw:60-64` and `guide.md:60-64:raw` of the same file, or `kb://<id>/guide.md:60-64:raw` and `skill://<name>:60-64:raw`
- **THEN** each pair returns lines 60 through 64 verbatim with the same range metadata, because the shape gate of each source admits both spellings
- **AND** a file literally named `guide.md:60-64:raw` still wins the host literal-path probe
- **AND** `notes:draft:raw` stays the raw read of `notes:draft`, because `draft` has no member-list shape

#### Scenario: A malformed suffix names the working forms on every source

- **WHEN** the model reads `kb://<id>/notes/a:b.md`, whose split-off suffix `b.md` is outside the grammar
- **THEN** the tool returns `invalid_selector` with the one message that names the forms that work
- **AND** on a `kb://` or `skill://` resource path the `%3A` spelling follows, here `kb://<id>/notes/a%3Ab.md`
- **AND** a malformed locator part, such as a segment that does not decode, stays `invalid_path`

#### Scenario: A listing and the catalog read their tails

- **WHEN** the model reads `/var/log/:-20` and `skill://:-10`
- **THEN** the directory read returns the last twenty entries of its requested level, as its single range
- **AND** the catalog read returns the last ten entries of its count, as its single range
- **AND** neither read adds context lines

#### Scenario: A selector on an image is refused

- **WHEN** the model reads `/work/shot.png:1-10`, `/work/shot.png:raw`, or `kb://<id>/diagrams/flow.png:raw`, and the first bytes of each file are a PNG image
- **THEN** the tool returns `invalid_selector` with the message `An image or PDF is read without a selector.`
- **AND** no image is decoded and no line content is returned

#### Scenario: A tail member on an image is refused before counting

- **WHEN** the model reads `:-20` of a host regular file whose first bytes are a JPEG image
- **THEN** the tool returns `invalid_selector`
- **AND** the tool does not count the lines of the file

#### Scenario: An image result has no line metadata

- **WHEN** the model reads `/work/shot.png` without a selector and its first bytes are a PNG image
- **THEN** the image result carries no requested or shown range, `nextOffset`, or `truncated` field

### Requirement: Reads through symbolic links report the real path

When a file `read` on an absolute host path opens a file whose canonical absolute path differs from the normalized path as given, because the path or any component of it is a symbolic link, the result SHALL carry that canonical path as `realPath`. A directory listing SHALL NOT carry `realPath`; its header is the path as given and its link entries carry their own targets. The header and line numbering SHALL remain those of the path as given; `realPath` SHALL count against the result bound like every other result field and SHALL be present before the result is measured, SHALL be absent when the two paths are equal, and SHALL be omitted with the read otherwise unaffected when the canonical path cannot be resolved. `kb://` and `skill://` reads SHALL NOT carry `realPath`. A `skill://` result SHALL instead carry the real package directory as `realSkillDirectory` in its envelope when it differs from `skillDirectory`, reserved before content exactly as the other envelope fields are; when the real directory cannot be resolved the field is omitted and the read is otherwise unaffected.

#### Scenario: File read through a linked directory

- **WHEN** the model reads `/home/u/.agents/skills/octocat/SKILL.md` and `octocat` is a symbolic link to `/home/u/dotfiles/skills/octocat`
- **THEN** content and header are exactly those of the path as given
- **AND** the result carries `realPath: /home/u/dotfiles/skills/octocat/SKILL.md`, counted within the result bound

#### Scenario: Ordinary read carries no real path

- **WHEN** the model reads a file whose normalized path contains no symbolic link, including one written with `..` segments
- **THEN** the result carries no `realPath`

#### Scenario: Skill result names both directories

- **WHEN** the model reads `skill://octocat` and the package is a symbolic link beneath its configured source
- **THEN** `skillDirectory` is the link path beneath the source
- **AND** the envelope also carries `realSkillDirectory` with the real package directory

### Requirement: Multi-range reads return context-bounded intervals

A regular-file `read` SHALL accept two or more comma-separated `N`, `N-M`,
`N+K`, `N-`, or `-K` members, or `raw:` followed by two or more comma-separated
`N`, `N-M`, `N+K`, `N-`, or `-K` members. `N-` and `-K` are resolved against
the file's line count before the sort and merge below, exactly as a bare selector
resolves them. A resolved empty `N-` member is dropped when it is a later
requested start; on a nonempty file, it fails with `invalid_selector` when it is
the first requested start, including when all members of a comma list resolve
empty.
Every bound SHALL satisfy the existing positive safe-integer rules. Invalid
bounds and more than 64 input ranges SHALL fail with `invalid_selector`. Empty
members, whitespace, or malformed members SHALL fail the whole request with
`invalid_selector` on every source.
The tool SHALL sort ranges by start, merge overlapping or adjacent ranges,
expand each merged interval by one preceding and one following source line
when available, clip the expansion to the file bounds, and merge expanded
intervals that overlap or sit adjacent. Raw multi-range requests SHALL NOT
expand context. A comma-separated request SHALL report plural range fields
even if normalization and expansion leave one interval.

For a non-raw, non-outline Markdown source, each merged expanded passage SHALL
also prepend its ancestor headings as specified by the ranged Markdown ancestor
requirement.

Absolute literal-path precedence and scheme-specific authorization SHALL apply
before reading as for existing selectors. Directory comma selectors SHALL fail
with `invalid_selector`; ordinary directory selectors SHALL remain unchanged.

Multi-range results SHALL replace singular `requestedRange` and `shownRange`
with `requestedRanges` and `shownRanges`, arrays of one-based inclusive
`{startLine, endLine}` intervals. `requestedRanges` SHALL retain the merged
pre-expansion request; `shownRanges` SHALL describe only emitted lines,
including expansion. Content SHALL concatenate selected source lines in source
order, using existing numbered rendering or verbatim raw rendering, without gap
markers. `representation`, `path`, and `truncated` SHALL retain their existing
meanings. On reaching EOF, shown ends SHALL clip to available source and later
ranges SHALL emit nothing; EOF alone SHALL NOT indicate truncation. A nonempty
file whose first requested start exceeds EOF SHALL fail with
`invalid_selector`. On a nonempty file, a comma list whose members all resolve
empty SHALL fail as a start past the last line. On an empty file, an all-empty
comma list whose first requested start is line 1 SHALL return empty content and
empty plural range arrays; a later first start SHALL fail. An empty file
starting at line 1 SHALL return empty content and empty arrays; other starts
SHALL fail.

The existing serialized-result cap, including metadata and the authority's
envelope, and shared 2,000-line ceiling SHALL apply once to the entire result.
If the required metadata cannot fit, the call SHALL fail with `invalid_selector`.
The tool SHALL return a prefix of expanded ranges, favoring whole ranges:
after emitting one complete range, a subsequent range that cannot fit SHALL be
omitted in full and end the read. If the first range cannot fit, the tool SHALL
emit the complete source lines from its prefix that fit. An individually
oversized line SHALL be omitted and skipped without ending the read: the tool reports truncation and continues past it.
A truncated result's zero-based `nextOffset`, when present, SHALL identify the
first remaining selected line, skipping gaps and an individually oversized
line that cannot fit on retry. It SHALL be absent when no selected line remains.
A caller SHALL resume by trimming `requestedRanges` at `nextOffset + 1` and
re-running sort, merge, and expansion on the trimmed request, rather than
reading a continuous interval through gaps. Context lines MAY reappear across
retries, as in single-range continuations. Single-range continuation SHALL
remain unchanged, and single-range result fields remain singular unless the
ranged Markdown ancestor rule promotes them.

#### Scenario: Touching expansions merge into one block

- **WHEN** a file read requests `:4-5,7-8`
- **THEN** the expansions 3..6 and 6..9 merge and content contains lines 3 through 9 exactly once
- **AND** requested ranges remain 4..5 and 7..8

#### Scenario: Unsorted overlapping ranges become one context-bounded block

- **WHEN** a file read requests `:20-30,5-10,10+10`
- **THEN** it merges the request to 5..30 and emits lines 4 through 31 exactly once, subject to file bounds
- **AND** requested ranges contain the interval 5..30 and shown ranges contain 4..31 when they fit

#### Scenario: Disjoint windows stay separate and raw reads stay verbatim

- **WHEN** a file read requests `:5-10,20-30` or `:raw:5-10,20-30`
- **THEN** the numbered read emits 4..11 and 19..31 as two shown ranges
- **AND** raw content has only lines 5..10 and 20..30 verbatim with no generated prefixes, context, or gap markers

#### Scenario: Later range waits for continuation

- **WHEN** `:5-10,20-30` fits the first expanded range but not all of the second
- **THEN** it emits only lines 4..11, reports truncation and `nextOffset: 18`
- **AND** a retry that trims `requestedRanges` at 19 reads `:20-30` with fresh expansion

#### Scenario: First range exceeds the line ceiling

- **WHEN** `:1-2500,4000-4010` targets a sufficiently long file with short lines
- **THEN** it emits lines 1..2000, reports truncation and `nextOffset: 2000`
- **AND** the remaining request is `:2001-2500,4000-4010`

#### Scenario: The line ceiling is shared across ranges

- **WHEN** `:1-1499,3000-4500` targets a sufficiently long file with short lines
- **THEN** it emits only lines 1..1500 because the second whole expanded range exceeds the remaining 500-line budget
- **AND** it reports truncation and `nextOffset: 2998`; a retry reads `:3000-4500`

#### Scenario: EOF limits shown ranges only

- **WHEN** a 25-line file is read with `:5-10,20-30,40-50` and output fits
- **THEN** requested ranges remain 5..10, 20..30, 40..50 and shown ranges are 4..11 and 19..25
- **AND** the result is not truncated and has no continuation

#### Scenario: First start past EOF fails despite context

- **WHEN** a 5-line file is read with `:6-7,20-25`
- **THEN** the tool returns `invalid_selector`
- **AND** no context line is emitted

#### Scenario: Expansion clips at the first line

- **WHEN** a file read requests `:1-2,5-6`
- **THEN** the expansions 1..3 and 4..7 merge and content contains lines 1 through 7 exactly once
- **AND** no line before line 1 is synthesized

#### Scenario: Invalid member rejects the request

- **WHEN** a nonliteral host read selector is `:5-10,,20-30`, `:5-10,0-2`, or contains 65 ranges
- **THEN** the tool returns `invalid_selector` without returning any selected content
- **AND** a malformed `kb://` suffix such as `:5-10,,20-30` returns `invalid_selector` like a host selector, because the locator before the suffix parses

#### Scenario: Literal filename wins

- **WHEN** `/tmp/report:5-10,20-30` exists as a regular file and is read
- **THEN** it is read as the literal filename without applying ranges

#### Scenario: Resolved tail and open-ended members join one request

- **WHEN** a 40-line file is read with `:1-5,-20` or `:raw:1-5,30-`
- **THEN** the members resolve to 1..5 and 21..40, or to 1..5 and 30..40, and the shipped sort, merge, and context expansion run on the resolved ranges
- **AND** the raw form emits only the resolved lines verbatim, without context, gap markers, or prefixes

#### Scenario: An empty all-empty comma request retains plural fields

- **WHEN** an empty regular file is read with `:1-,2-`
- **THEN** the read succeeds with empty content, `requestedRanges: []`, and `shownRanges: []`
- **AND** `truncated` is false

### Requirement: Directory reads return a deterministic bounded listing

When `read` targets an existing directory without a range selector, it MUST
return a listing of that directory and of its immediate child directories'
entries, two levels deep. The first content line MUST be the header: the
directory path as the caller gave it. The header MUST NOT count as a listing
entry. Each entry MUST render on its own line. An entry indents two spaces per
level below the requested directory. The listing renders `- name/` for a
directory, `- name` for a regular file, `- name@/ -> <target>` for a symbolic
link whose target is a directory, and `- name@ -> <target>` for a symbolic link
whose target is a regular file. It renders `- name@? -> <link text>` for a
symbolic link that dangles or resolves to a special entry. It renders
`- name?` for any other entry kind, such as a FIFO, socket, or device.
`<target>` MUST be the canonical absolute path the link resolves to, so a
model without shell access learns where a link leads. A dangling link MUST show
its raw link text, because it cannot resolve. A link whose text cannot be read
MUST render as the bare `- name@`. A `kb://` listing MUST render every symbolic
link as the bare `- name@`, with no target kind and no target, because a
Knowledge result exposes no resolved host path. Rendering a link MUST read its
metadata and target path only. It MUST do so only for the entries the listing
assembles. These are the requested level, the requested slice of it, and the
capped head of each child directory the policy enters. It MUST NOT open a link.
Symbolic links found as entries MUST NOT be descended, whatever their target
kind. Special entries MUST NOT be opened or followed. A link whose target is a
directory MUST order among non-directory entries by name, as a link does
today. A symbolic link given as the target path MUST resolve to its target
directory, as file reads resolve today.

The listing MUST apply the walk policy to every entry it reaches by traversal.
The requested directory itself MUST NOT be filtered, whatever the policy names.
A fixed infrastructure entry MUST render as an entry, with no entries below
it. This holds when an ignore rule also names that entry, because the fixed
set decides first, as the walk policy states. An entry that an ignore rule
excludes, and that the fixed set does not name, MUST NOT render. Such an entry
MUST NOT count in the requested level's entry count. A host or Machine
listing MUST apply the ignore files of the walked tree, as the walk policy
defines them. A `kb://` listing MUST render a fixed infrastructure entry with
no entries below it, and it applies no ignore file.

The listing MUST count entries below the second level, and it MUST NOT render
them. A directory with no entries MUST render `(empty directory)` as its only
line after the header. Within one directory, directories MUST order first.
Then entries order by name under the runtime's default `localeCompare`. Hidden
entries MUST render. The listing MUST be a pure function of entry names,
kinds, counts, link target kinds and targets, the walk policy, and that
comparator. Two reads of a directory whose entries and link targets are
unchanged on one host MUST produce identical content. The comparator resolves
against the runtime's default locale. Ordering is therefore stable per host,
not defined across hosts. Result details MUST identify the path and the
directory kind. Listing lines MUST carry no generated line-number prefixes.

#### Scenario: Vault structure is listed in one read

- **WHEN** the model reads a directory containing files, subdirectories, and a symbolic link
- **THEN** content starts with the header, lists directories before files at each level, renders each child directory's entries indented beneath it, and marks the symbolic link with `@`, its target kind, and its canonical target without listing anything beneath it

#### Scenario: An infrastructure directory renders without its entries

- **WHEN** the model reads a repository root that holds `.git`
- **THEN** the listing renders `- .git/` among the directories
- **AND** no entry below `.git` renders

#### Scenario: An ignored entry is absent from the listing

- **WHEN** the model reads a repository root whose `.gitignore` names `dist/`
- **THEN** the listing holds no `dist` entry
- **AND** a read of `dist/` itself still lists that directory

#### Scenario: A gitignored fixed entry still renders without children

- **WHEN** the model reads a repository root whose `.gitignore` names `node_modules/`
- **THEN** the listing renders `- node_modules/` with no entries below it

#### Scenario: The requested directory is never filtered

- **WHEN** the model reads `/home/u/repo/.git/`
- **THEN** the listing shows the entries of that directory, header and children
- **AND** the policy does not apply to the requested path

#### Scenario: A Space listing renders its jj directory without entries

- **WHEN** the model reads a `kb://` Space root that holds `.jj` and `.git`
- **THEN** the listing renders `- .git/` and `- .jj/` with no entries below them
- **AND** `read kb://<space>/.git/HEAD` still opens that file

#### Scenario: A Machine listing omits an ignored tree

- **WHEN** a Machine directory holds `.ignore` naming `.agents/`
- **THEN** the listing of that directory holds no `.agents` entry
- **AND** a read of `.agents/` itself still lists that directory

#### Scenario: Special entry is marked and never opened

- **WHEN** the model reads a directory containing a FIFO
- **THEN** the FIFO appears as `- name?` in order among the files
- **AND** the read completes without opening it

#### Scenario: Symbolic link target is listed

- **WHEN** the model reads a path that is a symbolic link to a directory
- **THEN** the result lists the target directory's entries
- **AND** the header is the path as given

#### Scenario: Empty directory

- **WHEN** the model reads a directory with no entries
- **THEN** content is the header followed by `(empty directory)`

#### Scenario: Listing is deterministic

- **WHEN** the model reads the same unchanged directory twice
- **THEN** both results have byte-identical content and details

#### Scenario: Linked package directory shows where it leads

- **WHEN** the model reads a directory containing `octocat`, a symbolic link to a directory elsewhere on the host, and `herdr`, a symbolic link whose target no longer exists
- **THEN** the listing renders `- octocat@/ -> <canonical target directory>` and `- herdr@? -> <raw link text>`
- **AND** neither link is descended or opened

#### Scenario: Knowledge listing shows a link without its target

- **WHEN** the model lists a `kb://` directory containing a symbolic link
- **THEN** the link renders as `- name@` with no target kind and no target
- **AND** the read of that link still fails `not_found`

#### Scenario: Link rendering is deterministic and unaffected by siblings

- **WHEN** an entry is added beside a symbolic link and the directory is read again
- **THEN** the link's line is byte-identical to the previous read
- **AND** the entry order rule is unchanged

### Requirement: Directory listing bounds favor the requested level

Each directory read for a listing MUST keep at most 10,000 entry names for ordering and MUST count
the entries beyond that budget. A requested directory over the budget MUST fail with
`directory_too_large`, the entry count, and no listing. A child directory over the budget MUST
render only its `- name/` line and one indented `… N entries` line with the exact count. The budget
MUST NOT cap the requested directory's own entries. Within the budget, a child directory MUST
render at most 20 entries in order, then one `… N more` line with the omitted count when any were
omitted. An empty child directory MUST render its `- name/` line alone, so a bare child line means
empty and an `… N entries` line means elided. When the rendered two-level listing exceeds the common
native result cap, the tool MUST replace whole child blocks from the last, each block by one
indented `… N entries` line with that child's total entry count, and MUST keep every requested-level
line. That marker MUST count toward the requested level size and MUST NOT occupy an entry index.
When the requested level and its markers still exceed the cap, ordinary truncation MUST apply over
the requested-level entries in order, each marker with its entry, and `nextOffset` MUST name the
next requested-level entry index not emitted. A range selector on a directory path MUST produce a
flat listing of the requested level: the header, then the selected entries by one-based entry
index, with no child entries and no context expansion, whether or not the two-level listing would
fit. `nextOffset` MUST name the next entry index of the requested level. A `:raw` selector on a
directory MUST fail with a selector error.

#### Scenario: Requested directory over the traversal budget fails closed

- **WHEN** the model reads a directory holding more than 10,000 entries
- **THEN** the tool returns `directory_too_large` with the entry count
- **AND** it emits no listing

#### Scenario: Child directory over the traversal budget is elided

- **WHEN** a child directory holds more than 10,000 entries
- **THEN** the listing shows that child's `- name/` line followed by `… N entries` with the exact count
- **AND** no entry of that child is rendered

#### Scenario: Large child directory is summarized

- **WHEN** a child directory holds more than 20 entries
- **THEN** the listing shows its first 20 entries in order followed by `… N more` with the exact omitted count

#### Scenario: Oversized listing keeps the requested level

- **WHEN** the rendered two-level listing exceeds the common result cap but the requested level fits
- **THEN** whole child blocks are replaced last-first by `… N entries` lines until the listing fits
- **AND** every requested-level entry remains present with no partially rendered child block
- **AND** an empty child directory still renders as a bare `- name/` line

#### Scenario: Oversized requested level pages by selector

- **WHEN** the requested directory's own entries alone exceed the common result cap
- **THEN** the result carries the ordinary truncation details with `nextOffset`
- **AND** a range selector such as `:201-400` on the same directory returns the header and entries 201 through 400 of the requested level only

#### Scenario: Range selector on a small directory is flat

- **WHEN** the model reads a directory whose two-level listing fits the cap, with the selector `:1-5`
- **THEN** content is the header followed by the first five requested-level entries
- **AND** no child directory entries appear

#### Scenario: Raw selector on a directory is rejected

- **WHEN** the model reads a directory path with the `:raw` selector
- **THEN** the tool returns a selector error and no listing

### Requirement: Exact edit replaces one current unique match

`edit` MUST accept an absolute local path, a valid `file://` alias, a non-empty `oldText`, and
`newText`. While a Workspace is entered, it MUST also accept a relative local path resolved from
the Workspace root under the local path rules above. A file alias is always absolute and is decoded
before the native operation. `edit` MUST read the current file at execution time and MUST require
exactly one exact occurrence of `oldText`. A missing or ambiguous occurrence MUST fail without
mutation. An unrelated change elsewhere in the file MUST NOT block a correct unique replacement.
Calls that target the same path MUST execute one after the other in the host runtime. The operation
MUST keep the bytes outside the replacement. The result MUST carry bounded post-edit `content`
with two adjacent live lines on each side when available, marked `truncated` when the bound cuts
it. It MUST carry `cut: true` for that same cut, so a cap that overwrites `truncated` cannot hide
it. It MUST carry the post-edit line count as `lineCount` and `display` with `startLine`,
`oldText`, and `newText`. The result MUST NOT carry a diff. No prior
read, snapshot tag, read hash, or permission rule is required in this iteration.

#### Scenario: Unrelated change does not block edit

- **WHEN** another writer changes a different paragraph after the model read, while `oldText` remains one exact match
- **THEN** edit replaces the match and preserves the unrelated change

#### Scenario: Changed target fails without mutation

- **WHEN** another writer changes the exact old text before edit executes
- **THEN** edit returns a stale/missing-target error
- **AND** it does not write the replacement

#### Scenario: Duplicate target fails closed

- **WHEN** `oldText` occurs more than once
- **THEN** edit returns an ambiguity error with no mutation
- **AND** it does not replace every occurrence implicitly

#### Scenario: Sequential same-path calls are first-writer-wins

- **WHEN** two edit calls both request `-Foo +Bar` and `-Foo +Baz` against the same current bytes
- **THEN** the first call applies
- **AND** the second call observes the changed bytes and fails without overwriting the first result

#### Scenario: File URL edit uses the decoded host target

- **WHEN** `edit` targets `file:///tmp/guide.md` with one matching `oldText`
- **THEN** it applies the exact unique replacement to `/tmp/guide.md`
- **AND** it reports the same post-edit region and decoded result identity as an edit naming `/tmp/guide.md`

#### Scenario: Workspace-relative edit uses the resolved local path

- **WHEN** the model edits `src/app.ts` while a Workspace is entered at `/work/project`
- **THEN** the host applies the edit to `/work/project/src/app.ts`
- **AND** the result identifies `/work/project/src/app.ts` as the path used

#### Scenario: The stored edit carries display data and no diff

- **WHEN** the model replaces lines 12-13 of a 40-line `src/app.ts` with three lines
- **THEN** the stored result carries `display` with `startLine` 12, the two replaced lines as `oldText`, and the three new lines as `newText`
- **AND** it carries `content` for lines 10 to 16, `lineCount` 41, and no `diff` key

### Requirement: Write creates or explicitly replaces

`write` SHALL accept `path`, `content`, and a boolean `replace` argument;
absent or `false` SHALL select create-only, `true` SHALL select replace mode,
and every other type SHALL be rejected by the input schema before dispatch and
in production before any mutation. A valid `file://` alias is accepted
wherever an absolute local path is accepted, is always absolute rather than
Workspace-relative, and is decoded under the native file locator requirement.
In create mode it SHALL create a new regular file when the target is absent,
creating missing intermediate directories beneath the resolved authority root
on every scheme. It SHALL fail with `file_exists` when the target already
exists, regardless of the provided content, and with `not_regular_file` when an
intermediate path component exists and is not a directory. Create mode SHALL
otherwise behave exactly as before this change.

In replace mode (`replace: true`) `write` SHALL require the target to exist as
a regular file at validation time and SHALL replace its entire contents
atomically. A target that is absent, or that is deleted by an uncoordinated
external process after validation and before publication, SHALL fail with
`not_found` under the host-ordering guarantee and SHALL create no file under it;
no guarantee beyond that boundary is made, and a widening race is the specified
behavior, identical in kind to `edit` today. A replace target that is a
directory SHALL fail with `not_regular_file` and change nothing. On an absolute
or Workspace-projected local path, or a decoded `file://` alias, a symbolic
link at the target SHALL resolve to and replace its target entry exactly as
`edit` does, and a dangling symbolic link SHALL fail with `not_found`; on a
`kb://` locator, the target SHALL resolve with the leaf required to exist, and
a symbolic-link component SHALL fail as it does today. A successful replace
SHALL preserve the target's existing permission bits and SHALL be marked
`replaced`, distinct from the `created` marker of a create-mode success.

Both modes SHALL validate UTF-8 content and enforce shared output limits before
any byte changes, and SHALL leave the target unchanged on every failure.
Non-boolean `replace` values SHALL fail schema validation before dispatch.
Native file size SHALL NOT be restricted by the legacy Knowledge byte limit.
Every result SHALL identify the target as the caller named it: the submitted
absolute path for an absolute path, the projected absolute path for a
Workspace-relative path, the decoded host path for a `file://` alias, or the
locator for a `kb://` write, never the resolved host path. The create-mode
`file_exists` message SHALL name `replace` as the explicit path for replacing
the file's contents, and the replace-mode `not_found` message SHALL state that
`replace` requires an existing target and that omitting it creates a new file.
Write SHALL NOT produce sibling-name suggestions on either failure.

#### Scenario: Non-boolean replace value is rejected

- **WHEN** write receives `replace` as a non-boolean value such as `"true"` or `1`
- **THEN** the input schema rejects the call before dispatch
- **AND** no file is read, created, or modified

#### Scenario: New file is created

- **WHEN** write targets an absent path with valid bounded content
- **THEN** the file is created atomically
- **AND** the result identifies the created target as the caller named it: the submitted absolute path for an absolute path, the projected absolute path for a Workspace-relative path, or the locator for a `kb://` write, never the resolved host path

#### Scenario: Missing intermediate directories are created

- **WHEN** write in create mode targets `research/2026/note.md` beneath a root where `research/` does not exist
- **THEN** the intermediate directories and the file are created
- **AND** an intermediate component that exists as a regular file fails with `not_regular_file` and creates nothing

#### Scenario: Existing file is protected

- **WHEN** write without `replace`, or with `replace: false`, targets an existing file
- **THEN** the tool returns `file_exists`
- **AND** it does not overwrite or truncate that file

#### Scenario: Existing file is replaced by explicit replace

- **WHEN** write with `replace: true` targets an existing regular file with valid bounded content
- **THEN** the file's entire contents are the new content
- **AND** the result is marked `replaced`, carries no `created` marker, and names the target as the caller named it

#### Scenario: Replace preserves permission bits

- **WHEN** write with `replace: true` targets an existing regular file with a permission mode other than the create default
- **THEN** after the replace the file's permission bits are unchanged from before it

#### Scenario: Replace on a missing target fails and creates nothing

- **WHEN** write with `replace: true` targets an absent path
- **THEN** the tool returns `not_found`
- **AND** it creates no file and no intermediate directory, and the message states that `replace` requires an existing target and that omitting it creates a new file

#### Scenario: Replace on a dangling symbolic link fails

- **WHEN** write with `replace: true` targets a dangling symbolic link on an absolute path
- **THEN** the tool returns `not_found`
- **AND** the link is left unchanged and nothing is created

#### Scenario: Replace resolves a symbolic link like edit

- **WHEN** write with `replace: true` targets an absolute symbolic link to an existing regular file
- **THEN** the link's target file's contents are replaced
- **AND** the link remains a link to that file

#### Scenario: Replace on a directory fails

- **WHEN** write with `replace: true` targets an existing directory
- **THEN** the tool returns `not_regular_file`
- **AND** it does not create, rename, or modify any entry

#### Scenario: Replace validates content before any byte changes

- **WHEN** write with `replace: true` supplies content that is not valid UTF-8 or exceeds the shared output limits
- **THEN** the tool returns the corresponding validation error
- **AND** the existing file's bytes are unchanged

#### Scenario: Replace with empty content truncates

- **WHEN** write with `replace: true` supplies empty content for an existing regular file
- **THEN** the file exists with zero bytes and the result is marked `replaced`

#### Scenario: Knowledge replace follows locator authority

- **WHEN** write with `replace: true` uses a `kb://` locator whose leaf file exists
- **THEN** the file is replaced under the locator-named target with the Knowledge envelope and never the resolved host path
- **AND** a locator whose leaf or any parent directory is missing returns `not_found` and creates nothing

#### Scenario: Workspace-relative write reports the absolute path used

- **WHEN** the model creates `notes/draft.md` with `write` while a Workspace is entered at `/work/project`
- **THEN** the host creates `/work/project/notes/draft.md`
- **AND** the result identifies `/work/project/notes/draft.md` as the path used

#### Scenario: File URL write uses the decoded host target

- **WHEN** write with `replace: true` targets `file:///tmp/guide.md` and the target is an existing regular file
- **THEN** it replaces `/tmp/guide.md` atomically under host mutation ordering
- **AND** the result identifies `/tmp/guide.md` rather than the submitted URL

### Requirement: Native mutations have a durable pre-effect fence

Before an alpha native `edit` or `write` changes bytes on any scheme, the trusted runtime MUST durably record a stable mutation attempt identity and target operation metadata. The recorded target MUST be the canonical locator: a `machine://` locator for a Machine mutation and the `kb://` locator for a Knowledge mutation, never a resolved host path. A mutation MUST NOT bind the Run to a worker. A retry on another worker MUST find the open attempt by its identity.

If a retry or recovery observes an unsettled attempt, it MUST return an unknown outcome and MUST NOT invoke the mutation again. A known result MUST be settled before the model advances. Client replay MUST return the stored result without the filesystem operation.

#### Scenario: Retry finds an open native mutation

- **WHEN** a worker dies after it records a native mutation attempt but before it settles its result
- **THEN** recovery reports `outcome_unknown`
- **AND** a queue retry does not execute the same edit or write again

#### Scenario: Knowledge mutation is fenced on any worker

- **WHEN** a worker dies after it records a `kb://` edit attempt and a different worker retries the Run
- **THEN** recovery reports `outcome_unknown` on that worker
- **AND** the retry does not execute the edit again and does not fail with `executor_unavailable`

#### Scenario: Settled native mutation replays safely

- **WHEN** a client reconnects after a native mutation result was durably settled
- **THEN** replay returns the stored result
- **AND** the filesystem operation is not repeated

#### Scenario: A Machine mutation is fenced on any worker

- **WHEN** a worker dies after it records an `edit` attempt on `machine://devl/srv/app/a.ts` and a different worker that reaches `devl` retries the Run
- **THEN** recovery reports `outcome_unknown` on that worker
- **AND** the retry does not execute the edit again

### Requirement: Knowledge locators resolve through trusted owner authority

`read`, `edit`, and `write` SHALL accept `kb://<space-id>/<path>[:selector]`,
where `<space-id>` is the stable Knowledge Space identifier and `<path>` is a
Knowledge-relative path. The tool SHALL resolve the identifier through the
trusted Run owner's current access immediately before opening the child, under
tenant enforcement, on every call. An absent, removed, malformed, or other-owner
identifier SHALL return the same closed `knowledge_space_not_found` result. A
currently owned Space whose root or stable-ID child cannot be resolved safely
SHALL return `knowledge_space_unavailable`. Neither result SHALL reveal whether
another owner, row, or directory exists, and the tool SHALL NOT probe candidate
Space directories. Sibling-name suggestions on a missed `kb://` read SHALL be
drawn only from a parent directory that has already been proven inside the
resolved Space, SHALL never be produced when the Space itself is absent,
removed, or another owner's, and SHALL carry names only; the parent SHALL be
checked without following links immediately before it is opened for names,
and a symbolic-link parent SHALL yield the bare `not_found`.

The locator SHALL be split on `/` and on the first `:` after the Space
identifier before any decoding, and each path segment SHALL then be
percent-decoded exactly once; the Space identifier and the selector SHALL NOT
be decoded. A segment that fails to decode, or that decodes to a string
containing `/`, SHALL return `invalid_path`, and that check SHALL run on the
individual segment before segments are rejoined. Where a path has a literal
spelling that is valid under this grammar, that spelling and its encoded
spelling SHALL resolve to the same file; a segment containing `:` or a
literal `%` has no valid literal spelling and SHALL be addressed as `%3A` or
`%25`, and `/` SHALL never be encoded. Path
validation SHALL apply to the decoded segments and SHALL reject absolute
paths, empty components, `.` or `..` components, backslashes, NUL or control
characters, and paths above 1,024 UTF-8 bytes or 32 components, returning
`invalid_path`. A `kb://` locator emitted by the system SHALL encode a segment
only when it contains `:`, `?`, `#`, or `%`, and SHALL leave every other
character, spaces included, literal. It SHALL refuse every
symbolic-link component or entry without following it, returning `not_found`.
`kb://<space-id>` and `kb://<space-id>/` SHALL address the Space's directory and
list it under the directory listing requirements; a bare `kb://` or a locator
with no identifier SHALL fail with `invalid_path`. Beyond those rules, `kb://`
targets SHALL follow the same regular-file, directory, selector, context,
truncation, mutation, and `file_exists` behavior as absolute paths. No
Markdown-only or per-file byte policy SHALL apply to `kb://` operations, except
that the explicit `outline` representation is available only for content the
representation requirements identify as Markdown, and that a file whose leading
bytes match an accepted image signature or the PDF signature is bounded by the
media store's bounds under "Image decode refusals fail the read" and takes no
selector; text and raw reads of other files, edits, and writes are unaffected.

Every `kb://` result SHALL identify the target by its locator and SHALL carry
the response-time Knowledge Space identifier and display name. It SHALL expose
no configured root, resolved child path, hosted owner ID, credential, worker
identity, or raw filesystem diagnostic. Every successful `kb://` read or listing
SHALL include the Knowledge untrusted-content `notice`; content SHALL be returned
verbatim so that `edit` `oldText` can be copied from it once the generated
line-number prefixes are removed, or read with `:raw` to omit them. The
reserved-name rule of `tool-result-rendering` is the one exception: it MUST
escape a tag that names a reserved delimiter, so such a tag does not round-trip
into `oldText`. An `outline` read returns a selection of verbatim source lines
under that same rule while retaining the same locator, Space attribution, and
notice. A `kb://` read whose file is an image SHALL return the image result with
the same locator, Space attribution, and notice, and SHALL carry no line
content. A `kb://` read whose file is a PDF SHALL return the PDF result with the
same locator, Space attribution, and notice, and SHALL carry no line content.

The `kb://` grammar is the authority-aware locator that later schemes follow; a
scheme SHALL declare which of `read`, `edit`, and `write` it supports, and an
unsupported operation SHALL return a structured error without side effects.

#### Scenario: Search locator opens the passage

- **WHEN** the model calls `read` with a locator returned by `knowledge_search`, such as `kb://<id>/research/note.md:41-53`
- **THEN** the tool returns lines 41 through 53 with one adjacent context line on each side, numbered as native reads number them
- **AND** the result carries the Space identifier, display name, locator, and untrusted-content notice

#### Scenario: Another owner's Space is unresolvable

- **WHEN** the model supplies a locator whose identifier belongs to another owner
- **THEN** the tool returns `knowledge_space_not_found`
- **AND** the result is identical to the result for an absent identifier and no file is opened

#### Scenario: Locator carries no host authority

- **WHEN** a `kb://` read, edit, or write executes on a worker with no `tools.nativeExecutorId`
- **THEN** it resolves through the worker's configured Knowledge root and the Run owner
- **AND** it does not require or record an executor binding

#### Scenario: Space directory is listed

- **WHEN** the model calls `read` with `kb://<id>/`
- **THEN** the result is the deterministic two-level listing of the Space's directory with every entry shown as native listings show it
- **AND** the header is the locator as given

#### Scenario: Non-Markdown file is readable and writable

- **WHEN** the model writes `kb://<id>/data/table.csv` and then reads it back
- **THEN** both operations succeed under ordinary native semantics
- **AND** no Markdown-suffix or 1 MiB rule rejects either call

#### Scenario: Colon inside a Knowledge path is rejected

- **WHEN** the model calls `read` with `kb://<id>/notes/a:b.md`
- **THEN** the tool returns `invalid_selector`, because a literal `:` after the identifier starts the selector and `b.md` lies outside the grammar
- **AND** it does not probe for a literal file; the message names the working forms and the file is addressed as `kb://<id>/notes/a%3Ab.md`

#### Scenario: Encoded and literal spellings resolve alike

- **WHEN** the model calls `read` with `kb://<id>/01_Areas/Pet%20Projects/MOC.md` and then with `kb://<id>/01_Areas/Pet Projects/MOC.md`
- **THEN** both calls open the same file
- **AND** neither result reveals which spelling the filesystem holds

#### Scenario: Encoded separator cannot cross a boundary

- **WHEN** the model calls `read` with `kb://<id>/notes%2Fsecret.md`
- **THEN** the tool returns `invalid_path`
- **AND** `notes/secret.md` is not opened or probed, even though that literal path would be valid

#### Scenario: Malformed encoding fails closed

- **WHEN** the model calls `read` with `kb://<id>/reports/100%.md`
- **THEN** the tool returns `invalid_path`
- **AND** the description tells the model to write `%25` for a literal percent sign

#### Scenario: Edit copies verbatim content

- **WHEN** a note contains `<system>` in its text and the model reads it through `kb://` and then edits it using that text as `oldText`
- **THEN** the read returned the text unchanged
- **AND** the edit finds exactly one match and applies

#### Scenario: Knowledge outline keeps its attribution

- **WHEN** the model calls `read` with `kb://<id>/notes/guide.md:outline`
- **THEN** the result is the note's outline with the Space identifier, display name, locator, and untrusted-content notice
- **AND** `kb://<id>/notes/guide.md:outline:raw` returns `invalid_selector`, because `raw` is not a member `outline` accepts

#### Scenario: A Knowledge image keeps its attribution

- **WHEN** the model calls `read` with `kb://<id>/diagrams/flow.png` and the file's leading bytes are a PNG image
- **THEN** the result is the image result with `mediaType`, `width`, and `height`, plus the locator, Space identifier, display name, and untrusted-content notice
- **AND** it carries no `media` field and no `content`, and exposes no configured root or resolved child path

#### Scenario: Another owner's Knowledge image is not read

- **WHEN** the model reads `kb://<id>/diagrams/flow.png` and the identifier belongs to another owner's Space that holds a PNG at that path
- **THEN** the tool returns `knowledge_space_not_found`, identical to the result for an absent identifier
- **AND** no file is opened and no image is decoded for either owner

#### Scenario: A Knowledge PDF keeps its attribution

- **WHEN** the model calls `read` with `kb://<id>/papers/paper.pdf` and the file's leading bytes are `%PDF-`
- **THEN** the result is the PDF result with `mediaType`, `pages`, and `byteSize`, plus the locator, Space identifier, display name, and untrusted-content notice
- **AND** it carries no `media` field and no `content`, and exposes no configured root or resolved child path

### Requirement: Web locators are fetched by the native read tool

The native `read` tool MUST accept an absolute `http://` or `https://` locator as its `path`. The API process MUST fetch it through its own outbound HTTP, and the fetch MUST NOT need a Machine. The tool MUST admit no other web scheme. `edit` and `write` MUST reject a web locator with `invalid_path` before any request.

The tool MUST first cut a fragment and keep it only for the GitHub line-anchor rule. It MUST then split off a selector. It MUST then normalize the submitted web locator to its WHATWG URL serialization and request that text. The tool MUST normalize these forms and not refuse them, because none of them addresses a different resource:

- an uppercase scheme or host, and a percent-encoded or Unicode host,
- an explicit default port, a root dot on a host, and an empty path,
- unencoded path or query characters, and percent escapes in the path or query.

A refusal of them costs a call and teaches the model nothing for the next locator.

The tool MUST normalize path and query escapes in one pass that gives a fixed point:

- It MUST encode a `%` that does not start a valid escape as `%25`.
- It MUST decode an escape of an unreserved character (`A-Z`, `a-z`, `0-9`, `-`, `.`, `_`, `~`).
- It MUST keep every other escape encoded with uppercase hexadecimal digits, `%2F` included.

A second normalization of the normalized text thus changes nothing, and Stead forms no new escape. The tool MUST cut a fragment before any other step reads the locator, because the request drops it in any case. Only the GitHub line-anchor rule reads the cut fragment.

No normalization can repair these forms, so they MUST still fail before any request. They are a text that is not a URL, a scheme other than `http` and `https`, and userinfo. Userinfo MUST fail with `invalid_path`. Thus the tool never sends credentials that the model put in a URL, and the message MUST NOT repeat them. A suffix outside the selector grammar MUST fail with `invalid_selector` and name the forms that work. The locator before that suffix is a URL that this tool can request.

After the tool admits and canonicalizes the submitted locator, the read MUST consider the ordered, code-owned web adapters before the generic HTML and text ladder. The tool MUST select a matching adapter without network I/O. `:raw` MUST bypass every adapter and keep the raw-response behavior below. `:outline` MUST NOT bypass an adapter, because it describes the document that a plain read of the same locator returns.

The rendered document of the adapter that claims the locator is thus the input of the outline. An adapter MUST NOT add a tool id, a second permission group, or a different source authority. An adapter target is another derived locator, and the tool MUST admit it separately.

The requested text is not always the submitted text, so the permission decision MUST examine both. A reject clause that matches the submitted locator without its read selector, or its normalized form, MUST refuse the call. No spelling can thus miss a reject. The tool MUST decide the allow on the normalized form.

An allow names the resource that the call reaches, and the two texts are one resource. A redirect hop is a different resource, and the tool MUST admit it separately. The tool MUST also judge every address that a request connects to under the address-admission requirement below.

Only the `path` clauses of the `read` permission group MUST control the availability and restriction of web locators through `read`. A prefix allow admits the web, and a prefix or domain reject removes a host. This rule governs an attempt in `default` mode. Under `bypass`, the web is reachable without a `path` allow, as the Purpose of this capability states.

The system MUST NOT add a web tool id, a `tools.allowed` entry, a configuration block, or an advertisement condition for a web locator. `web_search`, which `web-search` specifies, is a separate tool with its own allowlist entry, configuration, and permission group. The `path` clauses of the `read` group do not restrict it. A process that does not advertise `read` MUST NOT reach a URL through it.

Each call MUST fetch again. The tool MUST NOT cache a response or a render, and a later selector read of the same locator MUST send a new request. The tool MUST NOT consult `robots.txt` or any publisher signal such as `content-signal`. The tool MUST NOT present a fetch as permission from the publisher.

The scheme split and the trailing selector rules that protect a `scheme://` prefix MUST apply unchanged. The tool never reads the colon of the scheme as a selector. The shipped trailing-selector split, the last colon after the last slash, governs the rest. The tool MUST recognize the `:raw` and `:outline` representation forms, and then the line-and-column form, before that last-colon fallback.

The tool MUST split a selector only from a locator that has a path and contains no `?` and no `#`. A colon in a query is thus part of the URL: `https://example.test/search?at=2026:10` is fetched as written. The only colon of a locator without a path opens its port. `https://example.test:88` is port 88, `https://example.test/:88` is line 88 of the site root, and `https://example.test:88/:88` is line 88 from port 88.

The model MUST write a literal colon in the last path segment of a locator without a query as `%3A`, as in `https://w.example/wiki/Special%3ASearch`. The tool always reads a trailing colon as a selector split. The grammar admits `raw`, `raw:<list>`, `outline`, and `outline:` with one line member. It admits the line members `N`, `N-M`, `N+K`, `N-`, and `-K`, with or without the unit letter `L`, and comma lists of them. It also admits the line-and-column form `N:M`. `:<list>:raw` is the same read as `:raw:<list>`. `Search` is outside the grammar, so `https://w.example/wiki/Special:Search` fails as `invalid_selector`.

`https://w.example/docs/2024:10` selects line 10 of `https://w.example/docs/2024`, and `https://w.example/docs/2024:10-20` selects lines 10 through 20. The tool MUST split a suffix `:outline` or `:outline:<range>` as the outline representation before the last-colon fallback. `https://h.example/p:outline:5-40` thus requests `https://h.example/p` and limits the outline to rendered lines 5 through 40. The model MUST percent-encode a literal colon in the last segment of a path that ends in `outline`.

Each other refusal MUST name the spelling that works, not the rule that the locator broke:

- A selector written directly after the authority, such as `https://example.test:1-5`, is not a URL, because `1-5` is not a port. The answer MUST be the serialization of the authority with that selector in its canonical spelling: `https://example.test/:L1-5`.
- For a port that is not a number, such as `https://example.test:abc/`, the answer MUST name that rule and the same locator without a port. The locator is absolute, and only its port is broken.
- A suffix can mean a line that the grammar cannot serve, such as `:12+`, or be outside the grammar, such as `Search`. The answer MUST then name the line forms first, as the selector refusal requirement gives them. It MUST name the encoding of the literal colon second.
- A selector can be past the end of the render or contain no line. The answer MUST then give the number of lines that the page rendered. The model cannot know that number before it reads the page.

#### Scenario: A web locator is fetched by the API process

- **WHEN** the model calls `read` with `https://example.test/guide`
- **THEN** the API process issues the request and returns the page content
- **AND** no Machine is needed, used, or reported

#### Scenario: A rejected cleartext scheme never reaches the network

- **WHEN** the `read` group rejects `path` matching `^http://` and the model reads `http://example.test/guide`
- **THEN** the call is rejected before any request is issued
- **AND** an admitted `https://` locator is unaffected by that reject

#### Scenario: A web locator is never mutated

- **WHEN** `edit` or `write` targets `https://example.test/guide`
- **THEN** it returns `invalid_path`
- **AND** no request is issued

#### Scenario: A noncanonical spelling is normalized, not refused

- **WHEN** the model reads `https://g%72okipedia.com/page`, `HTTPS://Example.test/guide`, `https://example.test:443/guide`, or `https://example.test./guide`
- **THEN** the read requests the normalized locator (`https://grokipedia.com/page`, `https://example.test/guide`) without a refusal first
- **AND** a reject clause written against the canonical spelling still refuses every one of those variants
- **AND** the decision examines the submitted text and the normalized text
- **AND** a reject clause written against the submitted spelling, such as one that names `%72`, also refuses

#### Scenario: An encoded unreserved character cannot slip past a path reject

- **WHEN** the `read` group rejects `path` matching `^https://example\.test/private` and the model reads `https://example.test/%70rivate`
- **THEN** the call is rejected before any request, because the normalized text is `https://example.test/private`
- **AND** `https://example.test/%%370rivate` is requested as `https://example.test/%2570rivate`, whose path, decoded once, is the literal `/%70rivate` that it named
- **AND** Stead's normalization thus forms no new escape
- **AND** a server that decodes a path twice can still read it as `/private`, which a path-scoped rule cannot bound
- **AND** `https://example.test/a%2fb` is requested as `https://example.test/a%2Fb`, still encoded

#### Scenario: A pathless host reads its port, a path reads its line

- **WHEN** the model reads `https://example.test:88`, which has no path for a selector to trail
- **THEN** the read requests `https://example.test:88/` on port 88, and the permission decision matched that same text
- **AND** `https://example.test/:88` requests the site root and returns line 88 of its render
- **AND** `https://example.test:88/:88` requests the root on port 88 and returns line 88 of it

#### Scenario: Userinfo in a locator fails closed

- **WHEN** the model reads `https://user:secret@example.test/guide`
- **THEN** the read returns `invalid_path` before any request
- **AND** no credential from the locator is sent to the host

#### Scenario: A colon in the last path segment is a selector unless encoded

- **WHEN** the model reads `https://w.example/wiki/Special:Search`
- **THEN** the read fails with `invalid_selector` and issues no request, because the split-off suffix is present but outside the grammar
- **AND** `https://w.example/wiki/Special%3ASearch` is fetched as written, while `https://w.example/docs/2024:10` selects line 10 and `https://w.example/docs/2024:10-20` lines 10 through 20 of `https://w.example/docs/2024`
- **AND** `https://w.example/wiki/Special:-5` is the last five rendered lines of `https://w.example/wiki/Special`, and the literal spelling of that same resource is `https://w.example/wiki/Special%3A-5`

#### Scenario: Outline representation splits before the last-colon fallback

- **WHEN** the model reads `https://h.example/p:outline:5-40`
- **THEN** the request targets `https://h.example/p` and the outline is scoped to rendered lines 5 through 40
- **AND** the `:outline` text is not sent as part of the URL path

#### Scenario: A refused locator names the spelling that works

- **WHEN** the model reads `https://example.test:1-5`, which no URL parser accepts because `1-5` is not a port
- **THEN** the read returns `invalid_path` that names `https://example.test/:L1-5`, and a new read of that locator returns lines 1 through 5 of the page
- **AND** a read of `https://example.test/guide:12+` returns `invalid_selector` that names the `:L5`, `:L5-10`, `:L5+10`, `:L5-`, and `:-L5` forms before the `%3A` spelling
- **AND** `https://example.test/guide:12-` reads line 12 through the last line of the render
- **AND** a suffix outside the grammar with no line number in it, such as `https://w.example/wiki/Special:Search`, names the same forms and then the encoded spelling

#### Scenario: A selector the page cannot serve reports the page's length

- **WHEN** the model reads `https://example.test/guide:100-200` and the render is 3 lines long
- **THEN** the read returns `invalid_selector` and reports that the page rendered 3 lines
- **AND** the message does not repeat the error type as its text

#### Scenario: A local-only allow does not admit the web

- **WHEN** the only allow clause of the `read` group is a `path` regex for `^machine://`
- **THEN** an `https://` locator matches no allow and is rejected as `no_allow` before any request

#### Scenario: Publisher signals are not permission

- **WHEN** a page's `robots.txt` disallows the path or its response carries `content-signal: ai-train=no`
- **THEN** an admitted read still fetches the locator and returns its content
- **AND** the read does not report or enforce the signal

#### Scenario: Read path clauses do not govern web search

- **WHEN** the `read` group has no allow for `^https://` and `tools.allowed`, `webSearch`, and `tools.permissions.web_search` admit `web_search`
- **THEN** a `web_search` call runs its engines and returns results
- **AND** a `read` of any returned `https://` URL is still rejected as `no_allow` before any request

### Requirement: Web fetch bounds fail fast and are never retried

Every web request SHALL carry `User-Agent: stead/<version>`, where the version
is the boot-time value instance configuration resolves for the running
process. The tool SHALL NOT rotate, randomize, or omit that value and SHALL
NOT claim another product's client identity. A request whose response
headers do not arrive within 10 seconds SHALL fail the call with
`headers_timeout`. A call that has not completed within 30 seconds, counted
across every request it issues, SHALL fail with `call_timeout`. The response
body SHALL be streamed against a 5 MiB cap, or a 20 MiB cap for a page
response, after any redirects, whose `Content-Type` is `application/pdf`, and
aborted past it with `body_too_large`, and a declared length above the cap
SHALL fail before the body is read; adapter and probe responses SHALL keep the
5 MiB cap whatever their type. `Accept-Encoding` SHALL be left to the runtime. A web call
SHALL NOT retry: a transport failure, a timeout, and an error status SHALL
each be reported to the model as an error observation with no second
attempt. A non-2xx status other than a redirect status (301, 302, 303, 307,
308, which the redirect requirement governs whether or not a `Location` is
present) on the first request, or on a
redirect hop, SHALL fail the call with `http_status` naming the status; a 429
SHALL additionally carry the `Retry-After` value when the response supplies
one. A status error SHALL NOT return the response body and SHALL NOT report
response headers other than that `Retry-After` delay. A redirect answer to a
probe request SHALL be followed under the shared redirect rules before any
terminal status is judged. An adapter request or its redirect chain whose
status, content type, or transport fails SHALL disqualify that adapter without
failing the call. Adapter requests share the 30-second call deadline, 5 MiB
per-response bound, and 20-hop redirect bound; the rendered adapter document
SHALL also be capped at 5 MiB, with no separate adapter request-count cap. A
probe request (an
alternate, a suffix candidate, or an `llms.txt` candidate) whose terminal
response answers a non-2xx status, or a refused content type, or which fails
on a bound of its own (a headers timeout, an oversized body, a transport
failure, or a redirect it cannot follow), SHALL disqualify only that
candidate, and the pipeline SHALL continue; a probe that exhausts the call's
deadline or its redirect budget SHALL fail the call, while a refusal inside
a probe's own redirect chain disqualifies only that candidate, as a refused
probe locator does. A
call SHALL issue at most one alternate request, one suffix-probe request,
and four `llms.txt` requests, and SHALL follow at most 20 redirects in total
across all of its requests.

#### Scenario: Every request identifies Stead

- **WHEN** any web request of an admitted read is inspected
- **THEN** its `User-Agent` is `stead/<version>` with the boot-time version
- **AND** the value does not vary between the call's requests

#### Scenario: A redirect is followed, not failed, and a bare redirect fails closed

- **WHEN** the first response is 302 with a `Location` header and policy admits the target
- **THEN** the hop is followed and the call does not fail with `http_status`
- **AND** a 302 without a parsable `Location` fails the call with `invalid_redirect`

#### Scenario: Slow headers fail at the header bound

- **WHEN** a server accepts the connection and sends no response headers within 10 seconds
- **THEN** the call fails with `headers_timeout`
- **AND** the body is not read

#### Scenario: A call over the total bound fails

- **WHEN** each response arrives inside the header bound but the call passes 30 seconds while following hops or probing alternates
- **THEN** the call fails with `call_timeout`
- **AND** no further request is issued for that call

#### Scenario: An oversized body is aborted

- **WHEN** a response other than an `application/pdf` page response declares or streams more than 5 MiB
- **THEN** the call fails with `body_too_large`
- **AND** the read stops streaming instead of buffering the remainder

#### Scenario: A PDF page response has a 20 MiB body bound

- **WHEN** a locator serves `application/pdf` with a 12 MiB body that starts `%PDF-`
- **THEN** the body is read whole under the 20 MiB bound and the read returns the PDF result
- **AND** an `application/pdf` page response that declares or streams more than 20 MiB fails with `body_too_large`, while a 6 MiB `text/html` response still fails with `body_too_large`

#### Scenario: Rate limiting is reported, not retried

- **WHEN** a server answers 429 with `Retry-After: 120`
- **THEN** the call fails with `http_status` naming 429 and the retry delay
- **AND** no retry is attempted

#### Scenario: An error status is not content

- **WHEN** a server answers 404 or 500
- **THEN** the call fails with `http_status` naming the status
- **AND** the response body is not returned as content

### Requirement: Web reads accept text and image bodies

A web read MUST accept only text bodies, image bodies, and PDF bodies. Text bodies are
`text/*` media types, `application/json`, `application/xml`, and any type whose
subtype carries a `+json` or `+xml` suffix, so `image/svg+xml` is a text body.
`text/markdown` MUST be handled as Markdown. An image body is a page response,
after any redirects, whose declared media type is `image/png`, `image/jpeg`,
`image/gif`, or `image/webp` and whose leading bytes match the PNG, JPEG, GIF,
or WebP signature; the format the bytes match, not the declared type, MUST
decide the result's `mediaType`. An image body MUST remain under the existing
5 MiB body bound, MUST end the ladder with `method` `image`, and MUST be
returned as the image result under the image read requirement, never as
content. A body declared as one of those image types whose leading bytes match
none of the four signatures MUST fail with `unsupported_media_type`, MUST
decode no image, and its body MUST NOT be returned as content. Any
selector on an image body, `:raw` included, MUST fail with `invalid_selector`
and MUST decode no image. A PDF body is a page response, after any redirects,
whose declared media type is `application/pdf` and whose leading bytes are
`%PDF-`. A PDF body MUST remain under the 20 MiB body bound the fetch-bound
requirement gives it, MUST end the ladder with `method` `pdf`, and MUST be
returned as the PDF result under the PDF read requirement, never as content. A
body declared `application/pdf` whose leading bytes are not `%PDF-` MUST fail
with `unsupported_media_type`, MUST parse no PDF, and its body MUST NOT be
returned as content. A PDF body over 100 pages MUST fail with
`media_too_large`, and a PDF body that is encrypted or does not open MUST fail
with `unsupported_media_type`. Any selector on a PDF body, `:raw` included,
MUST fail with `invalid_selector` under the PDF selector requirement. Every
other content type, `application/octet-stream` and `application/zip`
included, MUST fail with `unsupported_content_type` naming the received type,
and its body MUST NOT be returned as content. An adapter response, or an
alternate, suffix, or `llms.txt` probe response, with an image type or
`application/pdf` MUST count as a refused content
type. An adapter
response with a refused content type MUST disqualify that adapter with a
bounded `content_type` note and MUST not fail the source call. Only a
declared HTML type — `text/html` or `application/xhtml+xml` — MUST be
rendered. A `text/plain` body MUST be returned as served whatever it
contains, because a conversion guesses at structure and guessing on a body
the publisher declared as plain text costs more than it returns: a Markdown
file that opens with a block of inline HTML was extracted as an article and
lost every line after it. Any other accepted text body MUST be returned as
the content unchanged. Text MUST be decoded with the
charset from the `Content-Type`
parameter when present, else with a `<meta charset>` declaration found in the
first 2 KiB of the body, else as UTF-8.

#### Scenario: A JSON body is returned as text

- **WHEN** a locator serves `application/json`
- **THEN** the read returns the body text unchanged with `method` `text`
- **AND** a first response that is `text/plain` is returned unchanged with `method` `negotiated`

#### Scenario: A binary body is refused with its type named

- **WHEN** a locator serves `application/zip` or `application/octet-stream`
- **THEN** the read fails with `unsupported_content_type` naming that type
- **AND** no conversion or extraction is attempted

#### Scenario: Only a declared HTML type is rendered

- **WHEN** a response declares `text/plain` and its body is an HTML document
- **THEN** the body is returned as served with `method` `negotiated`, not extracted
- **AND** a `text/plain` README that opens with a block of inline HTML, such as `<div align="center">`, keeps every line

#### Scenario: A declared charset is honored

- **WHEN** a response declares `charset=iso-8859-1` and its body contains bytes outside ASCII
- **THEN** the returned text is decoded with that charset
- **AND** a response that declares no charset and carries no `<meta charset>` in its first 2 KiB is decoded as UTF-8

#### Scenario: An image body is returned as an image

- **WHEN** a locator serves `image/png` and the body's leading bytes are a PNG image of 1600 by 900 pixels
- **THEN** the read returns the image result with `method` `image`, `mediaType` `image/png`, `width` 1600, and `height` 900, and no `media` field
- **AND** the result carries no `content`, and the body is decoded without a media object
- **AND** the stored tool part keeps the image's retained bytes

#### Scenario: The bytes decide the image format

- **WHEN** a locator serves `image/png` and the body's leading bytes are a JPEG image
- **THEN** the read returns the image result with `mediaType` `image/jpeg`

#### Scenario: A declared image type over other bytes is refused

- **WHEN** a locator serves `image/png` and the body is an HTML document
- **THEN** the read fails with `unsupported_media_type`
- **AND** no image is decoded and no part of the body is returned as content

#### Scenario: A selector on a web image is refused

- **WHEN** the model reads `https://example.test/shot.png:raw` or `https://example.test/shot.png:1-5` and the locator serves `image/png` with PNG bytes
- **THEN** the read fails with `invalid_selector`
- **AND** no image is decoded and the raw bytes are not returned

#### Scenario: An SVG body stays text

- **WHEN** a locator serves `image/svg+xml`
- **THEN** the read returns the body text unchanged with `method` `text`
- **AND** no image is decoded

#### Scenario: An oversized image body fails the existing body bound

- **WHEN** a locator serves `image/png` with a body larger than 5 MiB
- **THEN** the read fails with `body_too_large`
- **AND** no image is decoded

#### Scenario: A PDF body is returned as a PDF result

- **WHEN** a locator serves `application/pdf` and the body is a 15-page PDF of 2,215,244 bytes that starts `%PDF-`
- **THEN** the read returns the PDF result with `method` `pdf`, `mediaType` `application/pdf`, `pages` 15, and `byteSize` 2215244, and no `media` field
- **AND** the result carries no `content`, and the body is parsed without a media object
- **AND** the stored tool part keeps the PDF's retained bytes

#### Scenario: A declared PDF over other bytes is refused

- **WHEN** a locator serves `application/pdf` and the body is an HTML document
- **THEN** the read fails with `unsupported_media_type`
- **AND** no PDF is parsed and no part of the body is returned as content

#### Scenario: A web PDF over the page bound or encrypted is refused

- **WHEN** a locator serves `application/pdf` with a 101-page PDF, and separately with an encrypted PDF
- **THEN** the first read fails with `media_too_large` and the second with `unsupported_media_type`
- **AND** neither returns a PDF result or any part of the body as content

### Requirement: Web HTML reads prefer publisher Markdown

The generic ladder begins only after matching adapters produce no result.

The first request for a page SHALL send `Accept: text/markdown,
text/plain;q=0.9, text/html;q=0.8, */*;q=0.5`, so a publisher that serves
Markdown or plain text for agents is used without a second request or a
local conversion. A first response that is `text/markdown` or
`text/plain` SHALL be returned as the content with `method`
`negotiated`, ungated and unconverted: the publisher's agent-facing body is
taken as it is. Otherwise, for an HTML body, the tool SHALL try, in order,
a Markdown alternate announced by the response's `Link` header or by a `<link
rel="alternate" type="text/markdown">` element in the page head, resolved to
an absolute URL, fetched, and reported as `method` `alternate`; then the
publisher's Markdown suffix probe, mapping `/a/b.html` to `/a/b.html.md`,
`/a/b` to `/a/b.md`, and `/a/b/` to `/a/b/index.md`, reported as `method`
`md-suffix`. The first candidate that passes the quality gate SHALL win and
end the search. The quality gate SHALL judge an alternate, a suffix candidate,
and the local render alike: more than 100 non-whitespace characters, not
HTML-shaped for a Markdown candidate, and not low quality, where a candidate
is low quality when it is under 1,024 characters and contains a JavaScript
or captcha gate phrase, or when more than 70 percent of its non-blank lines
are shorter than 40 characters and fewer than 40 of them reach that length,
since a render that carries 40 substantial lines is a document whatever its
shape and the fallback it would be sent to is the same page's raw HTML.
Every derived locator, meaning an alternate,
a suffix candidate, an `llms.txt` candidate, or a redirect hop, SHALL be
evaluated against the `read` permission group before its request through
the same evaluator and the same projection the call used, as if the model
had submitted it; a rejected probe locator, or a rejected hop inside a
probe's own redirect chain, SHALL disqualify that candidate without failing
the call and its decision SHALL be recorded like a hop decision, so a hostile
page cannot make a read of itself fail by announcing a refused alternate. A probe request SHALL send the same `Accept` header and
SHALL count against the call's total time, body, request, and redirect
bounds; a failure of its own disqualifies the
candidate without failing the call, while a spent call bound fails it. A candidate that fails the gate SHALL
NOT become the content, and a fetched candidate SHALL NOT be searched for
further alternates
or suffixes.
An adapter request is also a derived locator and SHALL use the same admission,
address, and shared-bound checks before it is issued.

#### Scenario: Negotiated Markdown wins without a second request

- **WHEN** the first request's response is `text/markdown`
- **THEN** the content is that body and `method` is `negotiated`
- **AND** the call issues no further request for that page

#### Scenario: A Link header alternate is fetched

- **WHEN** an HTML response carries `Link: <https://example.test/guide.md>; rel="alternate"; type="text/markdown"`
- **THEN** that URL is requested and its body is returned with `method` `alternate`

#### Scenario: A head alternate link resolves against the page

- **WHEN** a page's head declares `<link rel="alternate" type="text/markdown" href="/guide.md">`
- **THEN** `/guide.md` is resolved against the page's URL, fetched, and reported as `method` `alternate`

#### Scenario: The suffix probe finds a publisher file

- **WHEN** an HTML page at `https://example.test/a/b` announces no alternate and `https://example.test/a/b.md` returns Markdown that passes the gate
- **THEN** the content is that file and `method` is `md-suffix`

#### Scenario: A candidate that fails the gate does not win

- **WHEN** an alternate or suffix URL answers 404, serves `application/pdf`, returns an HTML error page, or returns a body of 40 characters
- **THEN** that candidate is not returned as the content and the call does not fail
- **AND** the next ladder stage in order decides the content

#### Scenario: A low-quality candidate is rejected

- **WHEN** a page's only Markdown candidate is 900 characters dominated by short navigation lines, or a short page whose text is a JavaScript gate notice
- **THEN** the candidate fails the gate
- **AND** the pipeline continues past it

#### Scenario: A refused alternate is skipped, not fetched

- **WHEN** the `read` group's only allow is `^https://docs\.example\.com/` and a page on that host announces `Link: <https://evil.example/x.md>; rel="alternate"; type="text/markdown"`
- **THEN** the alternate locator is rejected before any request, no request reaches `evil.example`, and the decision is recorded like a hop decision
- **AND** the pipeline continues with the suffix probe and the local render, and the call does not fail

#### Scenario: Probes carry the negotiated accept header

- **WHEN** any alternate or suffix probe request is inspected
- **THEN** it sends the same `Accept` value as the first request
- **AND** it counts against the call's total time and body bound

### Requirement: Web HTML reads fall back to a local render, llms.txt, and the raw body

Only when no publisher Markdown candidate wins SHALL the tool render locally:
Readability main-content extraction over the response body, converted to
Markdown with GFM tables and reported as `method` `readability`. When
Readability finds no article, the whole body SHALL be converted instead and
reported with the same method. The render SHALL open with the page's title as
a heading unless its own first line already is that title, because Readability
treats the title as the article's heading and strips it, leaving a page that
never names itself. Only when that render fails the quality gate
SHALL the tool probe `llms.txt`, requesting at most four candidates from the
deepest path segment up to the site root (the three deepest scopes and the
root) until one is accepted, reported as `method` `llms-txt`. An `llms.txt`
candidate SHALL be accepted on the length and not-HTML-shaped conditions
only, because an index file is short link lines by construction. When no
attempt is accepted, the tool SHALL return the response body with `method`
`raw` and a note explaining that the page could not be converted. A
JavaScript or captcha challenge SHALL fail the gate, be returned with
`method` `raw`, and carry a note naming the detected challenge. A text body
outside the negotiation set (JSON, XML, and other `text/*` types) SHALL be
returned unchanged with `method` `text`. `:raw` SHALL skip every probe and
conversion and return, untouched and with `method` `raw`, the body of the
final response after any followed redirects, with `finalUrl` naming that
response; a `:raw` read of a refused content type SHALL still fail under the
content-type rule.

#### Scenario: A page without publisher Markdown is rendered

- **WHEN** an HTML page offers no negotiated body, no alternate, and no passing suffix candidate
- **THEN** Readability's main content is returned as Markdown with GFM tables and `method` `readability`

#### Scenario: A render names the page it came from

- **WHEN** Readability strips the page title as the article's own heading, as it does for `https://example.com/`
- **THEN** the render opens with that title as a heading
- **AND** a render whose first line already is the title is not given a second one

#### Scenario: A Readability miss converts the whole body

- **WHEN** Readability finds no article on a page that still has content
- **THEN** the whole body is converted to Markdown and reported with `method` `readability`

#### Scenario: A passing render stops the search before llms.txt

- **WHEN** the local render passes the quality gate
- **THEN** no `llms.txt` candidate is requested

#### Scenario: llms.txt is probed from the deepest segment upward

- **WHEN** the local render fails the gate and `https://example.test/a/b/llms.txt` does not exist while `https://example.test/llms.txt` does
- **THEN** the walk requests the deeper candidate first and returns the root one with `method` `llms-txt`

#### Scenario: The raw body is the last resort, with a note

- **WHEN** every Markdown and render attempt fails the gate
- **THEN** the response body is returned with `method` `raw`
- **AND** `notes` explains that the page could not be converted and the content is not presented as converted text

#### Scenario: A challenge page is reported, not converted

- **WHEN** a response body is a JavaScript or captcha gate under 1,024 characters
- **THEN** it is returned with `method` `raw` and `notes` naming the detected challenge

#### Scenario: Raw mode fetches once

- **WHEN** the model reads `https://example.test/guide:raw`
- **THEN** the body of the final response is returned untouched with `method` `raw`, `finalUrl` names that response, and no Readability or Turndown step runs
- **AND** no alternate, suffix, or `llms.txt` request is issued

### Requirement: Web reads follow redirects under per-hop permission admission

A web read SHALL follow 301, 302, 303, 307, and 308 responses on any host,
up to 20 in total per call, and SHALL request each hop with the same bounds
and non-credential headers as the first. The submitted source request and
generic probes SHALL send no cookie, `Authorization`, or other credential. The
GitHub adapter MAY send its token only to `https://api.github.com` and a
same-origin API hop; it SHALL be removed before any cross-origin hop. The hop
locator SHALL be the `Location` value
resolved against the redirecting request's URL by the WHATWG URL parser and
serialized as its `href`, so a relative `Location` becomes absolute and the
serialization is what policy sees: lowercase host, an internationalized host
as punycode, default port dropped, empty path as `/`, path and query
percent-encoded and normalized as for a submitted locator. A fragment SHALL be dropped from the resolved locator
before admission and before the request, so the text policy matches is
exactly the URL the next request uses. A redirect status without a parsable
`Location`, or a resolved locator that carries userinfo or a scheme other
than `http` or `https`, SHALL fail the source request chain with
`invalid_redirect` before any request and SHALL NOT name the target. The same
condition on an adapter chain SHALL disqualify that adapter before its target
request. Before a hop's request is sent, the `read`
permission group SHALL be evaluated against that locator as if the model had
submitted it, through the same evaluator and the same projection the call
used. A rejected hop on the call's own request chain SHALL end the call with
a `permission_denied` error
whose result carries the rejected locator as `rejectedUrl` with its query
and fragment removed (origin and path only, so a signed query string in a
`Location` never reaches the model), bounded to 2,048 characters with
control characters removed, and whose message is the fixed hop template;
the rejected target's body SHALL NEVER be read. A rejected hop inside a
probe's own redirect chain SHALL disqualify that candidate instead, under the
adapter rule, so a page cannot end a read of itself through a redirect it
announced. A rejected hop inside an adapter chain SHALL disqualify that adapter.
When the
redirect budget is exhausted the call SHALL fail with `too_many_redirects`
and SHALL issue no further request. The result SHALL name the URL of the
response that produced the content as `finalUrl` and SHALL NOT enumerate the
hop chain: when a publisher-Markdown probe won, that is the probe's own
final URL, including any redirect it followed, rather than the page's. An
adapter result instead reports its source URL as `finalUrl`.
The `read` tool description SHALL state that redirects are
followed and that `finalUrl` reports where the content came from, so the
model does not re-fetch a page to learn its location. A hop admitted on its text
SHALL then connect only to the addresses the address-admission requirement
admits; a hop whose every address is refused SHALL end the call on the call's
own request chain and disqualify only the candidate on a probe's chain or the
adapter on an adapter chain, as that requirement states.

#### Scenario: A cross-host hop is followed when policy admits it

- **WHEN** `https://a.example/start` answers 302 to `https://b.example/guide` and the `read` group admits both URLs
- **THEN** the second request is issued and `finalUrl` is the b.example URL
- **AND** the result reports no hop chain

#### Scenario: A hop naming a rejected host ends the call without reading its body

- **WHEN** a redirect target is refused by a `read` reject
- **THEN** the call returns `permission_denied` with the fixed hop message and `rejectedUrl` carrying the resolved target's origin and path without query or fragment, bounded to 2,048 characters with control characters removed
- **AND** no request is sent to the refused target, so its body is never read, converted, or returned

#### Scenario: The hop limit bounds a redirect loop

- **WHEN** a server redirects more than 20 times within one call
- **THEN** the call fails with `too_many_redirects`
- **AND** no further request is issued

#### Scenario: A redirect to a credentialed or non-web target fails closed

- **WHEN** a hop's `Location` resolves to `https://user:secret@b.example/x` or to `file:///etc/passwd`
- **THEN** the call fails with `invalid_redirect` before any request to that target
- **AND** the error does not repeat the target

#### Scenario: A relative Location is resolved and normalized before policy

- **WHEN** `https://a.example/docs/start` answers 302 with `Location: ../Guide` and the `read` group allows `^https://a\.example/`
- **THEN** policy evaluates `https://a.example/Guide` and the request targets that URL
- **AND** `finalUrl` reports `https://a.example/Guide`

#### Scenario: A hop is judged by the address it resolves to

- **WHEN** a public page redirects to `https://files.example/private` and `files.example` resolves to `10.67.88.60`
- **AND** the `read` group allows everything and rejects `^https?://10\.67\.88\.60/private`
- **THEN** no connection is opened to `10.67.88.60` and the call ends with `permission_denied`, the refused-address message, and `rejectedUrl` `https://files.example/private`

#### Scenario: A hop to a private address is admitted by its text

- **WHEN** a redirect targets `http://127.0.0.1:8080/admin` and the `read` group admits that URL's text
- **AND** no reject matches its address locator `http://127.0.0.1:8080/admin`
- **THEN** the request is issued, because operator policy decides and no built-in address range refuses it
- **AND** the outcome is the same for a hostname whose address resolves into a private range

#### Scenario: The description explains where the content came from

- **WHEN** the packaged `read` description is rendered for a catalog that includes `read`
- **THEN** it states that redirects are followed and that the result reports the final URL

### Requirement: Web reads connect only to addresses the read group admits

Before each request a web read issues (the submitted locator, a redirect hop,
an announced alternate, a suffix candidate, or an `llms.txt` candidate) and
after that locator's own text is admitted, the tool SHALL determine the
addresses the request may connect to. An adapter request SHALL use this same
address resolution and pinning before it is issued. A host that is an IP literal SHALL be its
own single address. Any other host SHALL be resolved through the system
resolver, so hosts files and the platform's name service apply as they do for
every other process of the host, at most once per call: a later request of
the same call to the same host SHALL reuse that answer. Resolution SHALL count
against the request's header bound and the call bound, and a resolution
failure SHALL fail the request as a transport failure does. No CNAME or other
intermediate name SHALL be evaluated.

For every address, the `read` group SHALL be evaluated against an address
locator: exactly the URL the request uses with only its host replaced by
that address, keeping the scheme, port, path, and query; a read selector is
never requested and SHALL NOT be part of it. An IPv4 address SHALL be written
in dotted decimal, an IPv6 address in brackets in its WHATWG serialization,
and an IPv4-mapped IPv6 address, in whichever textual form the resolver or the
locator gave it, as the dotted IPv4 address it maps; an IPv6 zone identifier
SHALL be dropped. An address SHALL be judged in its own form: `0.0.0.0` and
`::` are not rewritten to the loopback addresses the platform may connect
them to. An address locator SHALL be judged by reject clauses only: an address
SHALL be refused when a reject clause matches its address locator or when the
evaluation exceeds the inspection limit, and SHALL otherwise be admitted
whether or not any allow clause matches it, because allow is decided on the
locator text the request was admitted by. A call evaluated without a compiled
permission policy SHALL admit no address.

The request SHALL connect only to admitted addresses, racing them under the
runtime's ordinary address selection. A refused address SHALL never be
dialed, and trying the next admitted address while the connection is being
established is part of one request, not a retry. The host SHALL NOT be
resolved again between the decision and the connection. A connection SHALL
serve only the request whose address locators admitted it and SHALL NOT be
reused by another request, even one to the same host.

When every address of a request is refused, that request SHALL NOT be issued.
On the call's own request chain (the submitted locator or one of its redirect
hops) the call SHALL end with `status: "error"`, `type: "permission_denied"`,
and the fixed refused-address message, and a refused hop SHALL also carry its
hostname locator as `rejectedUrl` under the hop rules; on a probe's chain only
that candidate SHALL be disqualified. An adapter chain whose addresses are
all refused SHALL disqualify only that adapter. No result, message, or note SHALL carry
a resolved address. Each distinct refused address SHALL be recorded as a
derived-locator decision of kind `address` under the provenance requirement of
`tool-call-permissions`.

#### Scenario: An address reject holds for every name

- **WHEN** the `read` group is `{ "allow": true, "reject": [{ "field": "path", "regex": "^https?://10\\.67\\.88\\.60/private" }] }`
- **AND** `export.corp`, `x.attacker.example`, and a redirect target each resolve to `10.67.88.60`
- **THEN** reading `/private` through any of them opens no connection and ends with `permission_denied` and the refused-address message
- **AND** reading `https://export.corp/data` connects to `10.67.88.60` and returns the page

#### Scenario: A refused address is skipped

- **WHEN** a host resolves to `10.0.0.5` and `93.184.216.34` and a reject matches only the `10.0.0.5` address locator
- **THEN** the request connects to `93.184.216.34` and never to `10.0.0.5`
- **AND** the call succeeds and records one `address` rejection

#### Scenario: An address needs no allow of its own

- **WHEN** the `read` group's only allow is `^https://docs\.example\.com/` and `docs.example.com` resolves to an address no clause names
- **THEN** the read is admitted and fetched

#### Scenario: The checked answer is the one dialed

- **WHEN** the resolver answers `93.184.216.34` for a host when the request is decided and would answer `127.0.0.1` to any later query
- **THEN** the request connects to `93.184.216.34` and never to `127.0.0.1`
- **AND** a later probe of the same call to that host connects to `93.184.216.34` without a second resolution

#### Scenario: An IP literal is judged in its address form

- **WHEN** the model reads `https://[::ffff:169.254.169.254]/latest` and a reject matches `^https?://169\.254\.169\.254[:/]`
- **THEN** the read is refused with no connection, because its address locator is `https://169.254.169.254/latest`

#### Scenario: A connection is not reused across paths

- **WHEN** `a.example` resolves to `10.0.0.5` and `10.0.0.6`, the page `https://a.example/page` connects over `10.0.0.5`, and a path-scoped reject refuses `10.0.0.5` for its suffix probe `https://a.example/page.md`
- **THEN** the probe opens a new connection to `10.0.0.6` and never sends its request over the page's connection or to `10.0.0.5`
- **AND** the page's content is returned

#### Scenario: A resolved IPv4-mapped answer is judged as IPv4

- **WHEN** a host resolves only to the AAAA answer `::ffff:10.67.88.60` and a reject matches `^https?://10\.67\.88\.60/private`
- **THEN** reading `/private` on that host opens no connection, because its address locator is `https://10.67.88.60/private`

#### Scenario: A selector is not part of the address locator

- **WHEN** a reject matches `^https?://10\.67\.88\.60/private$` and the model reads `https://export.corp/private:raw` with `export.corp` resolving to `10.67.88.60`
- **THEN** the read is refused with no connection, because the address locator is the requested URL `https://10.67.88.60/private`

#### Scenario: No resolved address reaches the model

- **WHEN** every address of the call's own locator is refused
- **THEN** the result carries the fixed refused-address message and no address text
- **AND** a probe candidate whose every address is refused is disqualified without an error

### Requirement: Web read results carry the final URL and retrieval method

A successful web read SHALL return the native read success object — `content`,
the requested and shown range or ranges, `nextOffset`, `truncated`, and `path`
as the locator with its selector stripped, as a local read reports it —
extended with `finalUrl` and `method`, plus `notes` only when
the tool has something to report. `method` SHALL be one of `negotiated`,
`alternate`, `md-suffix`, `readability`, `llms-txt`, `text`, `raw`, `adapter`,
`image`, or `pdf`, and SHALL name the ladder stage or adapter that produced the returned content.
For `method: "image"`, the result SHALL instead be the image result under the
image read requirement — `status`, `kind: "image"`, `mediaType`, `width`, and
`height`, with no `media` field — together with `path`, `finalUrl`, `method`,
and `notes` only when non-empty, and SHALL carry no `content`, range fields,
`nextOffset`, or `truncated`.
For `method: "pdf"`, the result SHALL instead be the PDF result under the PDF
read requirement — `status`, `kind: "pdf"`, `mediaType`, `pages`, and
`byteSize`, with no `media` field — together with `path`, `finalUrl`, `method`,
and `notes` only when non-empty, and SHALL carry no `content`, range fields,
`nextOffset`, or `truncated`.
For `method: "adapter"`, the result SHALL carry an `adapter` object with its
stable `id` and `route` (`native` or `rewrite`); `origin` SHALL be present only
for `rewrite`. The adapter result SHALL keep `finalUrl` equal to the source URL,
not its derived request target, and notes SHALL identify delegated content and
its origin when applicable. The result SHALL
NOT carry a `url` field, a `contentType` field, a `markdownTokens` field, a
text header before the content, or a metadata frontmatter block. Line
selectors SHALL apply to the rendered text exactly as to a local file, with
the existing context, range, `nextOffset`, and truncation rules, and the
rendered text SHALL be measured against the existing native read result bound,
which SHALL reserve space for `path`, `finalUrl`, `method`, `adapter`, and
`notes` before
truncating content. A `-K` member requested on an adapter document the web
plane cut at its 5 MiB document bound SHALL fail with `representation_too_large`
naming the cut and SHALL return no partial content, because the end of a cut
document is not the end the source holds; an `N-` member and an ordinary read of
the same document are unaffected and keep the ordinary truncation note. A web read SHALL NOT carry `realPath`. A selector read of
a locator read earlier SHALL refetch and rerender, and the tool SHALL NOT
promise that two reads of the same URL return the same text.

#### Scenario: The result is the native object plus the web fields

- **WHEN** a web read of a text body succeeds
- **THEN** the result carries `content`, the range metadata, `path` as the locator with its selector stripped (as a local read reports it), `finalUrl`, and `method`, with `notes` only when non-empty
- **AND** it carries no `url`, `contentType`, `markdownTokens`, leading text header, or frontmatter block

#### Scenario: Selectors address the rendered text

- **WHEN** the model reads `https://example.test/guide:10-20`
- **THEN** lines 10 through 20 of the rendered text are returned with the ordinary context lines and range metadata
- **AND** the request targets `https://example.test/guide` rather than a URL ending in the selector

#### Scenario: A long render truncates under the native bound

- **WHEN** the rendered text exceeds the native read result bound
- **THEN** the result reports `truncated` and `nextOffset` for the rendered text
- **AND** `path`, `finalUrl`, `method`, and any `notes` remain present

#### Scenario: A repeated read refetches

- **WHEN** the model reads the same locator twice, the second time with a different selector
- **THEN** two requests are issued and the second result reports the content the server returned then
- **AND** no cached render or stored snapshot is reused

#### Scenario: A tail member on a cut adapter document is refused

- **WHEN** the model requests a `-K` member of an adapter document the web plane cut at its 5 MiB document bound
- **THEN** the tool returns `representation_too_large` naming the cut and no content
- **AND** an `N-` member and the ordinary read of that document still return it with the ordinary truncation note

#### Scenario: Adapter provenance preserves the source identity

- **WHEN** a declared rewrite entry renders `https://x.com/jack/status/20` through `https://x.pcstyle.dev`
- **THEN** the result has `method: "adapter"`, `finalUrl: "https://x.com/jack/status/20"`, and an adapter object with route `rewrite` and origin `https://x.pcstyle.dev`
- **AND** its notes state that the content came through the configured origin

#### Scenario: An image result carries the web fields and no content

- **WHEN** `https://example.test/shot` redirects to `https://cdn.example.test/shot.png`, which serves `image/png` with PNG bytes
- **THEN** the result has `kind: "image"`, `mediaType`, `width`, `height`, `path` `https://example.test/shot`, `finalUrl` `https://cdn.example.test/shot.png`, and `method: "image"`
- **AND** it carries no `media`, `content`, range fields, `nextOffset`, `truncated`, `url`, or `contentType`

#### Scenario: A PDF result carries the web fields and no content

- **WHEN** `https://example.test/paper` redirects to `https://cdn.example.test/paper.pdf`, which serves `application/pdf` with a body that starts `%PDF-`
- **THEN** the result has `kind: "pdf"`, `mediaType` `application/pdf`, `pages`, `byteSize`, `path` `https://example.test/paper`, `finalUrl` `https://cdn.example.test/paper.pdf`, and `method: "pdf"`
- **AND** it carries no `media`, `content`, range fields, `nextOffset`, `truncated`, `url`, or `contentType`

### Requirement: Web adapter contract is ordered, admitted, and fallible

The adapter list is code-owned and ordered. With no `tools.webAdapters` setting, the system MUST enable every
built-in adapter. The operator can set a built-in name to `false` to turn that adapter off. The operator can
give settings to the `github` and `discourse` adapters. The operator can declare a rewrite route under a new
name with `use`. The operator can set `tools.webAdapters` to `false` to enable no adapter. The system MUST try
a declared rewrite route before the built-in adapters.

Each adapter MUST provide a pure synchronous `match` over the canonical source URL, a stable `id`, and one
route kind: `native` or `rewrite`. A native route MUST contact only fixed first-party origins. A rewrite
route MUST contact only its operator-declared target origin. The system MUST test an adapter only after the
source locator passes the submitted and normalized `read` permission checks. The system MUST test every
adapter before it runs the generic ladder. An adapter claims a URL that its `match` accepts. A URL that
every `match` rejects is unclaimed. It MUST reach the generic ladder with no adapter request and no note.
`:raw` MUST bypass every adapter. `:outline` MUST NOT bypass an adapter. The system applies it to the
rendered document of the claiming adapter.

Every request that an adapter derives MUST follow the rules of the generic web path. These rules are `read`
group admission and address resolution and pinning. They also include the 10-second header bound, the
30-second call bound, the 5 MiB per-response body bound, and the redirect rules. An adapter request is a
`GET`, unless the adapter supplies a body for a GraphQL or similar API. Such a request MUST be a `POST` of
that body with its `Content-Type`. The system admits it like any adapter request. A `POST` request MUST
follow no redirect, and a 3xx answer MUST fail it as `http_status`. The system MUST NOT cap the number of
adapter requests. The rendered adapter document MUST NOT exceed 5 MiB. The GitHub `token` MUST be the only
adapter credential. Every adapter other than `github` MUST send no credential. The system MUST send the
GitHub token only to `https://api.github.com`. The system MUST remove it before any cross-origin hop. An
adapter MUST NOT widen the source permission or bypass address admission.

A claimed URL fails when its primary request is refused before I/O, answers a non-2xx status, or is
rate-limited. A claimed URL also fails when its data cannot be parsed or its render is empty. A failed
claim MUST yield a bounded note that names the adapter and one failure category. The categories are
`permission`, `address`, `status`, `rate_limit`, `transport`, `parse`, `empty`, `binary`, `too_large`, and
`content_type`. The system MUST then try the next claiming adapter, and then the generic ladder. If the
primary request succeeds and a later request for the same document fails, the adapter MUST render the
content that arrived. The adapter MUST do the same when the call deadline or the document bound is
reached. It MUST attach one note for each missing section, and the note MUST name its category. A spent
shared call bound, or a caller abort before the primary request, MUST end the call under the existing web
contract. A native permission error on the submitted source request chain MUST end the call. A permission
error on an adapter chain MUST disqualify only that adapter. An adapter failure MUST NOT return a response
body to the model. A successful adapter MUST use the result provenance requirement, with the source URL as
`finalUrl`.

A rendered adapter outcome MUST declare the media type of its document, so the representation requirements
can decide whether a member applies. The GitHub adapter MUST label its issue, pull request, repository, and
commit renders `text/markdown`. It MUST label a decoded blob by the same extension table that the file
sources use. The Bluesky, npm, Hugging Face, Stack Exchange, crates.io, Hacker News, DOI, Discourse,
dev.to, Substack, OSV, Wikipedia, and Telegram adapters MUST label their renders `text/markdown`. The arXiv
adapter MUST forward the label of its converter. A rewrite adapter MUST forward the media type that its
inner render reports. The label is internal, and the system MUST NOT return it as a result field. A
successful adapter can return a directory read instead of text. The system MUST render it through the host
directory-read path with the call's selector and result budget. The result of that path, including the
`directory_too_large` refusal of the host, MUST be the call's result. The system MUST add no adapter note
and MUST NOT fall through to the generic ladder.

#### Scenario: Matching does no network work

- **WHEN** a canonical `github.com` issue URL is passed to the adapter list
- **THEN** the GitHub adapter claims it from URL shape alone
- **AND** no request occurs before the derived API locator is admitted

#### Scenario: An unclaimed URL is untouched

- **WHEN** no configured adapter's `match` accepts the admitted source URL
- **THEN** the generic ladder runs exactly as it does without adapters
- **AND** the result carries no adapter note and no `adapter` object

#### Scenario: A rejected adapter request falls through

- **WHEN** a claimed adapter derives `https://api.github.com/repos/o/r/issues/1`
- **AND** the `read` group rejects that API origin
- **THEN** no request is issued to `api.github.com`
- **AND** a note names the adapter and `permission`, after which the generic ladder may run

#### Scenario: A status or parse failure falls through without its body

- **WHEN** a claimed adapter's primary request answers a non-2xx status, a recognized rate limit, malformed data, or an empty render
- **THEN** the response body is not returned to the model
- **AND** the adapter records a bounded failure note and the next candidate may render the source

#### Scenario: A secondary request failure renders partial content with a note

- **WHEN** an adapter's primary request succeeded and a later request for the same document fails or the call deadline is reached
- **THEN** the content that arrived is rendered
- **AND** each missing section carries one omission note naming its category

#### Scenario: Raw mode skips all adapters

- **WHEN** a source URL is claimed by a configured adapter and the selector is `:raw`
- **THEN** no adapter request is issued
- **AND** the final response body follows the generic raw contract

#### Scenario: A directory result follows the host directory path

- **WHEN** an adapter succeeds with a directory read whose requested level
  exceeds the host per-directory entry budget
- **THEN** the call returns the host's `directory_too_large` refusal
- **AND** no adapter note is added and the generic ladder does not run

#### Scenario: A rewrite result identifies its origin

- **WHEN** a rewrite adapter succeeds through its declared origin
- **THEN** the result preserves the source URL as `finalUrl`
- **AND** `method: "adapter"`, an adapter object with route `rewrite` and that origin, and a provenance note identify it

#### Scenario: An adapter document carries its media type

- **WHEN** the GitHub adapter renders `https://github.com/o/r/issues/1`
- **THEN** its document is labeled `text/markdown` and `:outline` applies to that rendered document with `method: "adapter"` and the `adapter` object retained
- **AND** a decoded `data.json` blob is labeled by its extension, so `:outline` on it fails with `invalid_selector` naming the member's accepted media types

### Requirement: GitHub native adapter reads issues and pull requests

A configured `github` adapter SHALL claim canonical `github.com/{owner}/{repo}/issues/{number}`
and `github.com/{owner}/{repo}/pull/{number}` locators. Owner segments SHALL
match `^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$`; repo segments SHALL match
`^[A-Za-z0-9._-]{1,100}$` and SHALL not be `.` or `..`; numbers SHALL match
`^[1-9][0-9]{0,9}$`. `/pull/{number}.diff`, `/pull/{number}.patch`,
`/pull/{number}/files`, `/pull/{number}/commits`, `/pull/{number}/checks`,
the `/issues` and `/pulls` lists, Projects, search, run pages,
`raw.githubusercontent.com`, Enterprise hosts, and every write URL, and every
shape the release, gist, job, and discussion requirement does not name, SHALL be
unclaimed. Its REST requests SHALL be `GET` requests to
`https://api.github.com` with `Accept: application/vnd.github+json`.

An issue SHALL request `/repos/{owner}/{repo}/issues/{number}` and every
page of `/repos/{owner}/{repo}/issues/{number}/comments`. A pull request
SHALL request `/repos/{owner}/{repo}/pulls/{number}` and every page of
`/repos/{owner}/{repo}/issues/{number}/comments`,
`/repos/{owner}/{repo}/pulls/{number}/reviews`,
`/repos/{owner}/{repo}/pulls/{number}/comments`, and
`/repos/{owner}/{repo}/pulls/{number}/files`, and every page of
`/repos/{owner}/{repo}/commits/{head_sha}/check-runs` requested with
`filter=latest&per_page=100`. The whole document
SHALL be loaded before rendering, subject to the shared call deadline and the
5 MiB document bound; the model SHALL page the rendered text with the ordinary
`:N-M` selector, and each read SHALL refetch.

The issue view SHALL render `# Issue #{number}: {title}`, then the lines
`State`, `State reason` (when present), `Author`, `Created`, `Updated`,
`Labels`, and `URL`, then `## Body` with the body or `No description
provided.`, then `## Comments ({n})`. The pull request view SHALL render
`# Pull Request #{number}: {title}`, then `State`, `Draft`, `Author`, `Base`,
`Head`, `Reviews` as latest-per-reviewer counts (for example
`Reviews: 2 approved, 1 changes requested (latest per reviewer)`),
`Merge state` as the `mergeable_state` value returned, including `unknown`,
`Checks:` as counts from all check-runs pages requested with
`filter=latest&per_page=100` (for example
`Checks: 14 passed, 1 failed (lint), 2 pending`); the counts cover what the
endpoint returns, which GitHub limits to the 1000 most recent check suites.
If a check-runs page after the first does not arrive, the `Checks:` line
SHALL state the loaded counts plus `total_count` minus the loaded runs as
`{n} not loaded` (for example
`Checks: 97 passed, 1 failed (lint), 2 pending, 40 not loaded`); if the first
check-runs page does not arrive, the line SHALL render as
`Checks: unavailable`. A page that answers but cannot be parsed, or a first
page without a numeric `total_count`, SHALL count as not arriving. Either case
SHALL add an omission note naming check runs and its failure category. Then `Created`,
`Updated`, `Labels`, `URL`, and `Diff: https://github.com/{owner}/{repo}/pull/{number}.diff`,
then `## Body`, `## Files ({n})` listing every changed file with its status
and added/deleted counts, `## Reviews ({n})`, `## Review Comments ({n})`, and
`## Comments ({n})`. Every comment, review, and review comment SHALL be one
`### {author} · {timestamp}` heading at the same depth in source order,
followed by `ID`, `Reply to` (when the item answers another), `Location
{path}:{line}` and `Side` (review comments), `State` (reviews, the review's
own state such as `APPROVED`), and `URL` lines, then the body.
No `Review decision` line, patch text, or event timeline SHALL be rendered;
minimized comments SHALL render like any other comment.

Without a configured token, requests SHALL carry no credential and private
repositories SHALL not be claimed as readable. An optional operator token
SHALL be interpolated as a secret and sent only to `api.github.com`; it SHALL
never be sent to a rewrite target, a source host, or a redirected origin. The
token is instance-wide authority: every owner on the instance can address any
repository visible to that token. `429`, or `403` with
`x-ratelimit-remaining: 0` or with `retry-after`, SHALL be classified as
`rate_limit` with reset information when `x-ratelimit-reset` is also
available; `x-ratelimit-reset` alone SHALL not classify a response. Rate
limits are not permission errors and SHALL not be retried.

#### Scenario: An issue renders in the fixed layout with every comment

- **WHEN** the model reads `https://github.com/o/r/issues/12` and the issue has 230 comments
- **THEN** the adapter requests the issue and all three comment pages
- **AND** the rendered text has the title line, the metadata lines, `## Body`, and `## Comments (230)` with one `###` item per comment carrying `ID` and `URL`

#### Scenario: A pull request view carries Reviews, Checks, and Diff lines

- **WHEN** the model reads `https://github.com/o/r/pull/12`
- **THEN** the metadata block has `Reviews:` counts per latest review,
  `Merge state` as returned, `Checks:` counts from all check-runs pages
  requested with `filter=latest&per_page=100`, and `Diff: https://github.com/o/r/pull/12.diff`
- **AND** the `## Review Comments` items carry `Reply to` and `Location` lines
  instead of nested headings

#### Scenario: An unauthenticated GitHub read sends no token

- **WHEN** no GitHub token is configured and the model reads a public issue
- **THEN** the API request has no `Authorization` header
- **AND** the result is still eligible for the native adapter

#### Scenario: A token is never sent to another origin

- **WHEN** a token-backed GitHub API response redirects to another origin or a rewrite entry is next considered
- **THEN** no request to that other origin carries the GitHub token
- **AND** the redirected or rewrite request is either unauthenticated or disqualified

#### Scenario: An instance token has accepted cross-owner authority

- **WHEN** an operator configures a token that can read private repositories and two different Stead owners address repositories
- **THEN** both URLs are evaluated under the token's instance-wide authority
- **AND** the runbook identifies this as operator attestation, not tenant isolation

#### Scenario: Rate limit falls through with a note

- **WHEN** GitHub answers a claimed primary request with `403` and `x-ratelimit-remaining: 0`, or with `429` and `x-ratelimit-reset: 123`
- **THEN** the adapter records a `rate_limit` note with the reset information when available
- **AND** it returns no response body and does not retry, allowing the generic ladder to run

#### Scenario: A secondary page failure renders a partial pull request

- **WHEN** the pull request request succeeded and the third review-comment page answers `403` with `x-ratelimit-remaining: 0`
- **THEN** the metadata, body, files, reviews, loaded review comments, and comments are rendered
- **AND** a note states that review comments were omitted with `rate_limit` and the reset time

#### Scenario: Check runs load every page and report an unloaded remainder

- **WHEN** a pull request's check-runs `total_count` is 140 at
  `filter=latest&per_page=100` and the second check-runs page fails after the
  first arrives
- **THEN** both check-runs pages are requested and the 100 loaded runs are
  counted
- **AND** the `Checks:` line ends with `40 not loaded` and an omission note
  names check runs

#### Scenario: A failed first check-runs page renders the line as unavailable

- **WHEN** the pull request request succeeds and the first check-runs page
  fails
- **THEN** the pull request renders with `Checks: unavailable`, never with
  invented zero counts
- **AND** an omission note names check runs and the failure category

#### Scenario: An unparsable check-runs page counts as not arriving

- **WHEN** the first check-runs page answers `200` without a numeric
  `total_count`, or a later check-runs page answers `200` with a body that
  cannot be parsed
- **THEN** the first case renders `Checks: unavailable` and the second renders
  the loaded counts plus the `total_count` remainder from the first page
- **AND** the omission note names check runs with the `parse` category

#### Scenario: Private content without a token is not claimed

- **WHEN** an unauthenticated GitHub API response does not expose a private repository resource
- **THEN** the adapter falls through without claiming private content
- **AND** no API error body is returned to the model

#### Scenario: Unsupported GitHub shapes are unclaimed

- **WHEN** the source is `/pull/12.diff`, `/pull/12/files`, an `/issues` or `/pulls` list, an Actions run page, a Project, a search result, an Enterprise host, or a write URL
- **THEN** the adapter does not claim it and issues no request and no note
- **AND** the generic ladder handles the source exactly as before

### Requirement: GitHub native adapter reads repository code

A configured `github` adapter SHALL claim canonical
`github.com/{owner}/{repo}` repository roots, `/tree/{ref}[/{path}]`,
`/blob/{ref}/{path}`, and `/commit/{sha}` locators, with the owner and repo
grammars above and commit SHAs matching `^[0-9a-fA-F]{7,40}$`. Ref and path
segments SHALL be decoded once, SHALL be non-empty, not `.` or `..`, and free
of `\`, NUL, and control characters, and SHALL be re-encoded with
`encodeURIComponent` when building an API URL. Every request SHALL be a `GET`
to `https://api.github.com`; `raw.githubusercontent.com` SHALL never be
requested.

A blob SHALL request `/repos/{owner}/{repo}/contents/{path}?ref={ref}` with
the ref passed through `URLSearchParams`, base64-decode `content`, and render
valid UTF-8 text line-for-line without a heading, so `:N-M` addresses source
lines. NUL bytes, invalid UTF-8, an `encoding` of `none`, empty content for a
large file, or a declared size over the body bound SHALL be a `binary` or
`too_large` failure that falls through; binary bytes SHALL never be presented
as text. A commit SHALL request `/repos/{owner}/{repo}/commits/{sha}` and
render message, author, timestamp, the changed files with their status and
counts, loaded in pages of 100 until a short page; GitHub lists at most 3,000
files for a commit, so a list that reaches 3,000 files SHALL carry the note
`files omitted: too_large` marking it as possibly incomplete. The rendered
commit is paged with `:N-M` like any adapter document. The view SHALL also render `Diff: https://github.com/{owner}/{repo}/commit/{sha}.diff`; it
SHALL NOT render patches.

A directory SHALL request one
`/repos/{owner}/{repo}/git/trees/{ref}:{path}?recursive=1` (the root:
`/repos/{owner}/{repo}/git/trees/{ref}?recursive=1`), filter the result to
the requested level and one child level, and render the host directory
listing shape: the requested level, then each child directory's first 20
entries in order followed by `… N more`, with the same `… N entries`,
truncation, and range-selector rules as a host directory read. A response
over 5 MiB SHALL be `too_large` and fall through. A non-root directory whose
requested level exceeds the host per-directory entry budget SHALL end the
call with the host's `directory_too_large` error, exactly as a host directory
read does; that is a directory-read outcome, not an adapter failure, and it
does not fall through. A symlink entry (mode
`120000`) SHALL render with the host symlink marker as `- name@`, and a
submodule entry (mode `160000`) with the host special marker as `- name?`.
The repository root SHALL
additionally request `/repos/{owner}/{repo}` and render `Description`,
`Default branch`, `Visibility`, and `Language` lines before the listing, then
`## README` with the decoded `/repos/{owner}/{repo}/readme` content. When the
root's top-level entries exceed the host listing's per-directory entry budget
(the same count a host directory read bounds; child-level samples do not
count), the root SHALL render its metadata and README without the listing and
carry the section omission note `tree omitted: too_large`; this is a
render-time omission note, not an adapter failure, and nothing falls through.

Because a locator does not mark where a ref ends, the adapter SHALL try the
first segment after `tree/` or `blob/` as the ref. On a `404` with segments
remaining, it SHALL request `/repos/{owner}/{repo}/git/matching-refs/heads/{segment}`
and, when that yields no acceptable candidate, `/git/matching-refs/tags/{segment}`;
a candidate is acceptable only when it equals the remaining locator text or
is followed by `/` in it; the longest acceptable candidate SHALL be used and
the contents or tree request retried. A 40-character hexadecimal first
segment SHALL be treated as a SHA without a lookup. A `404` with nothing left
to split SHALL be a `status` failure.

#### Scenario: A public blob preserves source lines

- **WHEN** the model reads `https://github.com/o/r/blob/main/src/a.ts`
- **THEN** the adapter contacts only the admitted `api.github.com` contents endpoint, once
- **AND** the rendered file text is line-for-line so a trailing `:10-20` selector addresses source lines

#### Scenario: A binary or too-large blob falls through

- **WHEN** the GitHub contents object reports binary bytes, invalid UTF-8, `encoding: "none"`, empty large-file content, or a size above the body bound
- **THEN** the adapter records `binary` or `too_large` and returns no file text
- **AND** the source may continue through the generic ladder

#### Scenario: A branch containing a slash resolves through matching refs

- **WHEN** the model reads `https://github.com/o/r/blob/feature/foo/src/a.ts` and `feature/foo` is a branch
- **THEN** the contents request for ref `feature` answers `404`, `matching-refs/heads/feature` returns `refs/heads/feature/foo`, and the contents request is retried with `ref=feature/foo` and path `src/a.ts`
- **AND** a candidate such as `feature-old` is not accepted because it is not followed by `/` in the locator

#### Scenario: A tag shadowing a branch returns the tag's file

- **WHEN** tag `v1` and branch `v1/x` both contain `x/README.md` and the model reads `/blob/v1/x/README.md`
- **THEN** the first contents request at ref `v1` succeeds and the tag's file is returned
- **AND** this documented limit is not treated as an error

#### Scenario: A directory renders as a two-level listing

- **WHEN** the model reads `https://github.com/o/r/tree/main/apps`
- **THEN** one recursive tree request is issued and the listing shows the `apps` entries and each child directory's first 20 entries followed by `… N more`
- **AND** a `:1-10` selector and the result truncation behave as on a host directory

#### Scenario: Symlinks and submodules keep host markers

- **WHEN** a recursive tree response has entries of mode `120000` and `160000`
- **THEN** the symlink renders as `- name@` and the submodule as `- name?`
- **AND** neither renders as a plain file line

#### Scenario: An over-budget directory ends like a host directory

- **WHEN** `https://github.com/o/r/tree/main/big` has more top-level entries
  than the host per-directory entry budget and its tree response is under 5 MiB
- **THEN** the call ends with `directory_too_large`, as a host directory read
  over the budget does
- **AND** no fall-through to the generic ladder occurs

#### Scenario: An over-budget root omits only its listing

- **WHEN** a repository root has more top-level entries than the host
  per-directory entry budget
- **THEN** the metadata lines and `## README` render
- **AND** the listing is replaced by the omission note `tree omitted: too_large`
  and no fall-through occurs

#### Scenario: A repository root renders metadata, listing, and README

- **WHEN** the model reads `https://github.com/o/r`
- **THEN** the repository, tree, and readme endpoints are each requested once
- **AND** the text has `Description`, `Default branch`, `Visibility`, and `Language` lines, the two-level root listing, and `## README`

#### Scenario: A commit renders a summary with a Diff line

- **WHEN** the model reads `https://github.com/o/r/commit/c91b31c0`
- **THEN** the text has the message, author, timestamp, and each changed file with counts, up to 3,000 files
- **AND** `Diff: https://github.com/o/r/commit/c91b31c0.diff` is present and no patch text is rendered

#### Scenario: A commit at GitHub's file limit is marked

- **WHEN** a commit's file pages reach 3,000 files
- **THEN** all loaded files are rendered with counts and the view is paged with `:N-M`
- **AND** the note `files omitted: too_large` marks the list as possibly incomplete

### Requirement: GitHub native adapter reads releases, gists, Actions jobs, and discussions

A configured `github` adapter SHALL also claim `github.com/{owner}/{repo}/releases`
(without a `page` query parameter), `/releases/latest`, and
`/releases/tag/{tag}`; `gist.github.com/{id}` and `gist.github.com/{owner}/{id}`;
`github.com/{owner}/{repo}/actions/runs/{run}/job/{job}`; and
`github.com/{owner}/{repo}/discussions/{number}` only when the entry has a
`token`. A release SHALL request `/repos/{owner}/{repo}/releases/tags/{tag}`,
`/releases/latest`, or `/releases?per_page=30`, and render its tag, name,
author, dates, flags, assets, and Markdown body; a gist SHALL request
`/gists/{id}` and render each text file in a code fence without fetching any
file separately: a binary file SHALL be omitted, a truncated file that carries
a prefix SHALL render that prefix with a `truncated` note, and a truncated file
that arrived empty SHALL be omitted with `omitted: too_large`. A job SHALL request
`/repos/{owner}/{repo}/actions/jobs/{job}` and render its status, conclusion,
and steps; with a token it SHALL also request `/actions/jobs/{job}/logs`,
following its redirect without the token, and render the last 400 log lines
with timestamps and ANSI escapes removed, and without one it SHALL add
`log omitted: token required`. A discussion SHALL be one `POST` of a GraphQL
query to `https://api.github.com/graphql` rendering its category, author,
answer, and first 100 comments with their first 20 replies.

#### Scenario: A job without a token renders its steps

- **WHEN** no token is configured and the model reads a public `/actions/runs/{run}/job/{job}` URL
- **THEN** the adapter requests only the job and renders its steps with their conclusions
- **AND** the note `log omitted: token required` is attached

### Requirement: Bluesky native adapter reads public posts and accounts

A configured `bluesky` adapter SHALL claim only `https://bsky.app` locators
whose path is `/profile/{actor}`, `/profile/{actor}/post/{rkey}`,
`/profile/{actor}/followers`, or `/profile/{actor}/follows`, where `{actor}` is
an AT Protocol handle of at most 253 characters or a DID of at most 2,048
characters and `{rkey}` is 1-512 record-key characters other than `.` and
`..`; a `%3A` in `{actor}` or `{rkey}` SHALL be read as `:`, because `read`
takes a literal colon in the last path segment as a selector. Query and
fragment SHALL not change the claim; a trailing slash, another
host or port, `http`, search, feeds, lists, and every other path SHALL be
unclaimed. The adapter SHALL use only unauthenticated `GET` requests to
`https://public.api.bsky.app/xrpc/` with `Accept: application/json`: a post
requests `app.bsky.feed.getPostThread` for `at://{actor}/app.bsky.feed.post/{rkey}`;
a profile requests `app.bsky.actor.getProfile` and then
`app.bsky.feed.getAuthorFeed` with `filter=posts_no_replies&limit=30`; followers
and follows request `app.bsky.graph.getFollowers` or `app.bsky.graph.getFollows`
with `limit=100`, one page only.

A post SHALL render x.md's thread layout: the reachable ancestors oldest first
as `Parent`, the requested post as `Post`, then replies depth-first in the
order returned, labeled `Thread` while the post's author continues their own
chain and `Reply` otherwise. Each entry SHALL be a `## {label} · {i}/{n} —
{author}` heading, a `Replying to @{handle}` line when the entry answers a post
other than the requested one, the text with each link facet's display text
replaced by a Markdown link to its full URI, blockquoted media and quoted-post
lines, `Source:` with the post's `bsky.app` URL, and `Date:` with the record's
creation time; entries SHALL be separated by a `---` line between blank lines.
An unknown or malformed embed SHALL render nothing rather than fail the read.
A profile SHALL render its linked name heading, description, follower,
following, and post counts, and `## Latest posts` with one line per original
post among the 30 most recent feed items; reposts SHALL be omitted. A failed or
unparsable feed SHALL keep the
profile and add a `posts omitted: {category}` note. A follow list SHALL render
one linked line per account and state when more accounts were not loaded.

An account whose own label (`src` equal to its DID) is `!no-unauthenticated`
SHALL be withheld as bsky.app withholds it from a reader without a session; a
label another labeler applied SHALL be ignored. A requested post, profile, or
follow-list subject by such an account SHALL fall through with `empty`; such
an ancestor ends the ancestor chain, such a reply is omitted with its
subtree, such a quoted post renders as unavailable, and such a listed post or
account is omitted.

#### Scenario: A post renders as an x.md thread

- **WHEN** the model reads `https://bsky.app/profile/alice.test/post/p1` and the author replied to their own post
- **THEN** the adapter requests only `app.bsky.feed.getPostThread`
- **AND** the text has `Parent`, `Post`, `Thread`, and `Reply` headings with `i/n` positions, each followed by `Source:` and `Date:` lines

#### Scenario: A withheld account falls through

- **WHEN** the requested profile carries the `!no-unauthenticated` label
- **THEN** the adapter issues no feed request and falls through with `empty`

### Requirement: npm native adapter reads package pages

A configured `npm` adapter SHALL claim only `https://www.npmjs.com` and
`https://npmjs.com` locators whose path is `/package/{name}` or
`/package/{name}/v/{version}`, where `{name}` is an optionally scoped npm
package name of at most 214 characters; query and fragment SHALL not change the
claim, and every other path SHALL be unclaimed. The adapter SHALL send only
unauthenticated `GET` requests: the version manifest from
`https://registry.npmjs.org/{name}/{version}`, or `/{name}/latest` without a
version, with `Accept: application/json`; then
`https://registry.npmjs.org/-/package/{name}/dist-tags`; then
`https://cdn.jsdelivr.net/npm/{name}@{resolved version}/README.md`. It SHALL NOT request
the full registry document.

The render SHALL be `# {name}@{version}`, the description, then
`Deprecated`, `License`, `Homepage`, `Repository`, `Dist-tags`, `Engines`,
`Dependencies`, `Peer dependencies`, `Maintainers`, and `Tarball`
lines for the fields present, a `URL` line with the version's npmjs.com page,
and `## README` with the README text when it arrived. A manifest without a
string `name` and `version` SHALL fall through as `parse`; an optional field of
an unexpected shape SHALL be omitted rather than fail the read. A failed
manifest request SHALL fall through; a failed dist-tags or README request SHALL keep
the rest and add a `dist-tags omitted: {category}` or
`readme omitted: {category}` note.

#### Scenario: A package page renders manifest and README

- **WHEN** the model reads `https://www.npmjs.com/package/react`
- **THEN** the adapter requests `react/latest`, the dist-tags, and the resolved version's `README.md`
- **AND** the text starts with `# react@{version}` and ends with a `## README` section holding the README text

#### Scenario: A missing README keeps the manifest

- **WHEN** jsDelivr answers 404 for the version's `README.md`
- **THEN** the manifest lines render and the note `readme omitted: status` is attached

### Requirement: Hugging Face native adapter reads Hub repository pages

A configured `huggingface` adapter SHALL claim only `https://huggingface.co`
locators whose path is `/{owner}/{name}`, `/datasets/{owner}/{name}`, or
`/spaces/{owner}/{name}`; a model path whose owner segment is a Hub page such
as `docs`, `blog`, or `papers`, or whose name segment is an owner listing such
as `models` or `datasets`, SHALL be unclaimed, as SHALL every other path.
The adapter SHALL send only unauthenticated `GET` requests to
`https://huggingface.co`: `/api/{models|datasets|spaces}/{owner}/{name}` with
the `expand[]` fields its kind supports and `Accept: application/json`, then
`/[datasets/|spaces/]{owner}/{name}/raw/{revision}/README.md` at the reported
revision.

The render SHALL be `# {owner}/{name}` followed by `Kind`, `License`, `Gated`,
`SDK`, `Parameters`, `Downloads (last 30 days)`, `Likes`, `Tags`, `Created`,
`Updated`, and `Revision` lines for the fields reported, a `URL` line, and
`## README` with the card's text after its YAML front matter. A failed or
unparsable metadata request SHALL fall through; a README that does not arrive
SHALL keep the metadata and add a `readme omitted: {category}` note.

#### Scenario: A gated model renders its metadata

- **WHEN** the model reads `https://huggingface.co/meta-llama/Llama-3.1-8B`
- **THEN** the text has `Gated: manual` and the metadata lines
- **AND** the README answers 401, so the note `readme omitted: status` is attached

### Requirement: arXiv native adapter reads papers as full text

A configured `arxiv` adapter SHALL claim only `https://arxiv.org` and
`https://www.arxiv.org` locators whose path is `/abs/{id}`, `/pdf/{id}`,
`/pdf/{id}.pdf`, or `/html/{id}`, where `{id}` is a new-style
(`\d{4}.\d{4,5}`) or old-style (`archive[.XX]/\d{7}`) arXiv identifier with
an optional `v{n}` version; every other path SHALL be unclaimed. The adapter
SHALL send only unauthenticated `GET` requests: first
`https://arxiv.org/html/{id}`, converted like the generic Readability render
after each MathML element is replaced by its `alttext` LaTeX source, inline as
a code span and each display-equation table as a code block of its rows with
their equation numbers. When that request fails without ending the call, the
adapter SHALL request `https://arxiv.org/abs/{id}` and render it the same way
with a `full text omitted: {category}` note; when that also fails, the adapter
SHALL fall through. A render the quality gate rejects SHALL fall through as
`parse`.

#### Scenario: A PDF link reads as full text

- **WHEN** the model reads `https://arxiv.org/pdf/1706.03762`
- **THEN** the adapter requests `https://arxiv.org/html/1706.03762`
- **AND** the text carries the paper with its math as LaTeX and no MathML markup

#### Scenario: A version without HTML reads its abstract page

- **WHEN** `https://arxiv.org/html/{id}` answers 404
- **THEN** the abstract page renders with the note `full text omitted: status`

### Requirement: Stack Exchange native adapter reads question threads

A configured `stackexchange` adapter SHALL claim only HTTPS locators on
`stackoverflow.com` or its two-letter language or `meta.` subdomain,
`superuser.com`, `serverfault.com`, `askubuntu.com`, `mathoverflow.net`,
`stackapps.com`, or a one- or two-label `stackexchange.com` subdomain (each
optionally prefixed `www.`) whose path is `/questions/{id}`,
`/questions/{id}/{slug}`, `/questions/{id}/{slug}/{answerId}`, `/q/{id}`,
`/q/{id}/{user}`, `/a/{id}`, or `/a/{id}/{user}`; every other path SHALL be
unclaimed. The adapter SHALL send only unauthenticated `GET` requests to
`https://api.stackexchange.com/2.3/` with the host, without `www.`, as its
`site` parameter: for an `/a/` link `answers/{id}` to find its
question, then `questions/{id}` with `filter=withbody`, then
`questions/{id}/answers` with `filter=withbody&sort=votes&order=desc&pagesize=100`.
A `/q/{id}` whose question request returns no question SHALL be read as an
`/a/{id}` link, since short links name answers too. Root-relative links in
post bodies SHALL be resolved against the site's origin.

The render SHALL be `# {title}` with HTML entities decoded, `Score`/`Answers`
/`Views`, `Tags`, `Asked`, `Closed` when closed, `License`, and `URL` lines,
`## Question` with the body converted to Markdown, then each answer separated
by a `---` line as `## Answer · {i}/{n} — [accepted · ]score {score} — {author}`,
its body, and `Source:` and `Date:` lines, the accepted answer first. A failed
or unparsable question request SHALL fall through, and a response with no
question, or an `/a/` lookup with no answer, SHALL fall through as `empty`; a failed answers request SHALL keep
the question with an `answers omitted: {category}` note, and more than 100
answers SHALL add `answers truncated: the first 100 by score`.

#### Scenario: A Stack Overflow link renders the thread

- **WHEN** the model reads `https://stackoverflow.com/questions/11227809`
- **THEN** the adapter requests the question and its answers from `api.stackexchange.com`
- **AND** the accepted answer is `## Answer · 1/{n}` and every answer has `Source:` and `Date:` lines

### Requirement: crates.io native adapter reads crate pages

A configured `crates` adapter SHALL claim only `https://crates.io` and
`https://www.crates.io` locators whose path is `/crates/{name}` or
`/crates/{name}/{version}`; every other path SHALL be unclaimed. The adapter
SHALL send only unauthenticated `GET` requests:
`https://crates.io/api/v1/crates/{name}?include=default_version,keywords,categories,downloads`,
then, under the canonical name the API returned,
`/api/v1/crates/{name}/{version}` only when the URL names a version other
than the default, then the version's `/dependencies` and `/readme`. The crate
and version requests are primary: a failure or an unparsable payload SHALL
fall through, and a crate page whose crate reports no default version SHALL
fall through as `empty`. A failed dependency list or README SHALL keep the
rest with a `dependencies omitted: {category}` or `readme omitted: {category}`
note, and a spent call deadline on the dependency list SHALL skip the README
with the same category in its `readme omitted:` note.

The render SHALL be `# {name} {version}`, the description, metadata lines for
the fields present (`Yanked`, `License`, `Default version` when another
version was named, `Rust version`, `Edition`, `Downloads`, `Repository`,
`Homepage`, `Documentation`, `Keywords`, `Categories`, `Features`,
`Dependencies`, `Build dependencies`, `Dev dependencies`, `Published`), a
`URL` line, and `## README` with the README converted to Markdown, its empty
anchors (such as GitHub-style heading links) removed.

#### Scenario: A crate page renders its default version

- **WHEN** the model reads `https://crates.io/crates/serde`
- **THEN** the adapter requests the crate with its default version, then that version's dependencies and README
- **AND** the text starts with `# serde {version}` and lists dependencies by kind

#### Scenario: A link on the www host is read like crates.io

- **WHEN** the model reads `https://www.crates.io/crates/serde`
- **THEN** the adapter claims it and requests the same `https://crates.io/api/v1/crates/serde` endpoints as for `https://crates.io/crates/serde`

#### Scenario: README heading anchors do not render as empty links

- **WHEN** the README HTML opens a heading with `<a href="#usage" id="user-content-usage"></a>`
- **THEN** the heading renders as `## Usage`, with no `[](#usage)` link

### Requirement: Hacker News native adapter reads item threads

A configured `hackernews` adapter SHALL claim
`https://news.ycombinator.com/item` locators whose `id` query parameter is a
positive decimal item id, ignoring other query parameters; the story-list
paths are claimed by the story-list requirement below. The adapter SHALL send
one unauthenticated `GET` to
`https://hn.algolia.com/api/v1/items/{id}`; a failed or unparsable response,
and a poll or poll option, SHALL fall through.

The render SHALL use x.md's thread layout: the requested item as
`## Post · 1/{n} — @{author}`, then every reply depth-first in the response's
order as `## Reply · {i}/{n} — @{author}`, with a `Replying to @{author}` line
when the reply answers an item other than the requested one, the item's title
in bold and a `Link:` line when present, its text converted to Markdown,
`Points:` when present, and `Source:` and `Date:` lines; entries SHALL be
separated by a `---` line between blank lines. Dead and deleted comments,
which the API omits together with their replies, are not rendered.

#### Scenario: A story renders with its reply tree

- **WHEN** the model reads `https://news.ycombinator.com/item?id=8863`
- **THEN** the adapter requests only `https://hn.algolia.com/api/v1/items/8863`
- **AND** the text has one `Post` entry followed by one `Reply` entry per comment, each with `Source:` and `Date:` lines

### Requirement: Hacker News native adapter reads story lists

A configured `hackernews` adapter SHALL claim
`https://news.ycombinator.com` locators for the front page (`/`, `/news`,
`/front`) and `/newest`, ignoring query parameters; every other path SHALL be
unclaimed. The adapter SHALL send one unauthenticated `GET`, with
`hitsPerPage=30`, to `https://hn.algolia.com/api/v1/search?tags=front_page`
for the front page and `https://hn.algolia.com/api/v1/search_by_date?tags=story`
for `/newest`; a failed or unparsable response SHALL fall through.

The render SHALL be `# Hacker News: front page` or `# Hacker News: newest`,
then the first 30 stories as `- **{title}** — {points} points — {comments}
comments — {url} — {item URL}` bullets, omitting the fields the API does not
report; an empty page SHALL render `No stories.`, and a page whose API match
count exceeds the shown stories SHALL add a `stories truncated: the first 30
only` note. The front page's set matches the site's, in the API's points
order.

#### Scenario: The front page renders as a story list

- **WHEN** the model reads `https://news.ycombinator.com/`
- **THEN** the adapter requests only `https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=30`
- **AND** the text has one bullet per story, each with its points, comment count, and item URL

### Requirement: DOI native adapter reads work metadata

A configured `doi` adapter SHALL claim only `https://doi.org` and
`https://dx.doi.org` locators whose path, percent-decoded, is a DOI starting
`10.{4-9 digits}/`; a path that does not decode SHALL be unclaimed. The
adapter SHALL send one unauthenticated `GET` to
`https://api.openalex.org/works/doi:{doi}` with each path segment
percent-encoded and a fixed `select` of the rendered fields; a failed or
unparsable response SHALL fall through.

The render SHALL be `# {title}` (the DOI when the work has no title), then
`Retracted: yes` for a retracted work, `Authors`, `Published` (date, venue,
and type), `Cited by`, `Open access` with an open copy's URL, and `DOI` lines
for the fields present, then `## Abstract` with the text rebuilt from
OpenAlex's inverted index when one exists. The adapter SHALL NOT fetch the
open-access URL.

#### Scenario: A DOI renders metadata and abstract

- **WHEN** the model reads `https://doi.org/10.1145/3442188.3445922`
- **THEN** the adapter requests only the OpenAlex work for that DOI
- **AND** the text has the title, `Authors`, `Published`, and `DOI` lines and an `## Abstract` section

### Requirement: Discourse native adapter reads forum topics

A configured `discourse` adapter SHALL claim only HTTPS locators whose host,
without a port, is one of its configured `hosts` and whose path is `/t/{id}`,
`/t/{id}/{post}`, `/t/{slug}/{id}`, or `/t/{slug}/{id}/{post}`, optionally with
a trailing slash, where `{slug}` is never all digits; every other host and path
SHALL be unclaimed. The adapter SHALL send only unauthenticated `GET` requests
to the locator's origin: `/t/{id}.json`, then `/t/{id}/posts.json` with
`post_ids[]` for the posts among the first 200 of the topic's post stream that
the topic response did not carry, at most 100 ids per request. A failed or
unparsable topic request SHALL fall through; a failed posts request SHALL keep
the posts that arrived with a `posts omitted: {category}` note, and a topic
longer than the posts rendered SHALL add `posts truncated: the first {n} of
{total}`.

The render SHALL use x.md's thread layout: the first post as
`## Post · 1/{n} — {author}` with the topic title in bold, the rest as
`## Reply · {i}/{n} — {author}` with `Replying to …` when the reply targets a
post other than the first, each body converted to Markdown with root-relative
links resolved against the forum, and `Source:` and `Date:` lines.

#### Scenario: A listed forum's topic renders as a thread

- **WHEN** `hosts` lists `meta.discourse.org` and the model reads `https://meta.discourse.org/t/discourse-retort/35903/300`
- **THEN** the adapter requests `https://meta.discourse.org/t/35903.json` and the remaining posts among the first 200
- **AND** the text starts with the first post and notes `posts truncated: the first 200 of {total}`

### Requirement: dev.to and Substack native adapters read articles

A configured `devto` adapter SHALL claim only `https://dev.to/{username}/{slug}`
locators, with or without a trailing `/`, whose username has at least two
characters and is not a dev.to site page (`admin`, `api`, `dashboard`, `feed`,
`new`, `notifications`, `page`, `readinglist`, `search`, `settings`, `tag`,
`top`, `users`) and whose slug is not `series`, and SHALL send one
unauthenticated `GET` to
`https://dev.to/api/articles/{username}/{slug}`. A configured `substack` adapter
SHALL claim only `https://{publication}.substack.com/p/{slug}` locators, with or
without a trailing `/`, where `{publication}` is one host label other than
`www`, and SHALL send one unauthenticated `GET` to
`https://{publication}.substack.com/api/v1/posts/{slug}`. Every other locator
SHALL be unclaimed; a failed or unparsable response, and an article with no
body, SHALL fall through.

Each SHALL render `# {title}`, the description or subtitle when present,
`Author`, `Published`, and `Tags` lines for the fields present, a `URL` line,
and the body: dev.to's Markdown as written, Substack's HTML converted to
Markdown with root-relative links resolved. A Substack post whose audience is
not everyone SHALL add the note `body truncated: subscribers only`.

#### Scenario: A dev.to article renders its own Markdown

- **WHEN** the model reads `https://dev.to/lydiahallie/javascript-visualized-promises-async-await-5gke`
- **THEN** the adapter requests only the dev.to API article
- **AND** the text has the title, `Author`, `Published`, `Tags`, and `URL` lines, then the author's Markdown

### Requirement: OSV native adapter reads vulnerability advisories

A configured `osv` adapter SHALL claim only `https://osv.dev/vulnerability/{id}`,
`https://nvd.nist.gov/vuln/detail/{CVE id}`, `https://github.com/advisories/{GHSA
id}`, and `https://www.cve.org/CVERecord?id={CVE id}` locators, with or without
`www.`, and SHALL send one unauthenticated `GET` to
`https://api.osv.dev/v1/vulns/{id}`; a failed or unparsable response SHALL fall
through. The render SHALL be `# {id}: {summary}`, the `Withdrawn`, `Aliases`,
`Severity`, `CWE`, `Published`, `Modified`, `Related`, and `URL` lines present,
then `## Affected` with each package's range events, or its listed versions
when it has none, `## Details`, and
`## References`. A repository range SHALL name its repo, so a commit is not
rendered as a package version.

#### Scenario: A GitHub advisory renders from OSV.dev

- **WHEN** the model reads `https://github.com/advisories/GHSA-jfh8-c2jp-5v3q`
- **THEN** the adapter requests only `https://api.osv.dev/v1/vulns/GHSA-jfh8-c2jp-5v3q`
- **AND** the text lists the CVE alias, severity, and the affected Maven ranges with their fixed versions

### Requirement: Wikipedia native adapter reads articles

A configured `wikipedia` adapter SHALL claim only
`https://{lang}.wikipedia.org/wiki/{title}` and
`https://{lang}.m.wikipedia.org/wiki/{title}` locators without a query whose
decoded title does not start with a namespace-shaped prefix, one that runs
straight into a colon such as `Talk:` or `Kategorie:`, and SHALL send one unauthenticated `GET` to
`https://{lang}.wikipedia.org/w/rest.php/v1/page/{title}/html`, following the
same-origin redirect a redirect title answers with. A failed response, or an
article with no text after cleanup, SHALL fall through. The render SHALL be
`# {title}`, a `URL` line, and the body converted to Markdown with citation
markers, reference lists, navigation boxes, maintenance notices, the infobox,
hidden text, and images removed, formulas as their TeX source, code as fenced
blocks, and article links absolute.

#### Scenario: A redirect title renders its target article

- **WHEN** the model reads `https://en.wikipedia.org/wiki/Rust_language`
- **THEN** the adapter requests that title's page HTML and follows its redirect to `Rust_(programming_language)`
- **AND** the text starts with `# Rust (programming language)` and contains no `[1]` citation markers

### Requirement: Telegram native adapter claims public post and channel locators

A configured `telegram` adapter SHALL claim only `https` locators without a
port on `t.me`, `telegram.me`, or `telegram.dog` whose path is `/{name}`,
`/s/{name}`, `/{name}/{id}`, `/s/{name}/{id}`, or starts with `/c/`, where
`{name}` matches `[A-Za-z][A-Za-z0-9_]{3,31}` and `{id}` matches
`[1-9][0-9]{0,9}`. It SHALL issue at most one unauthenticated `GET` per read,
always to `https://t.me`. A query SHALL NOT change a post read.

#### Scenario: A post is read through the Post Widget

- **WHEN** the model reads `https://telegram.me/durov/400?single`
- **THEN** the adapter requests only `https://t.me/durov/400?embed=1&mode=tme` with `Accept: text/html`
- **AND** a query key on a post locator does not change the request

#### Scenario: A channel is read through the web preview with Telegram's cursor

- **WHEN** the model reads `https://t.me/durov`, `https://t.me/s/durov?utm_source=x`, or `https://t.me/s/durov?before=390`
- **THEN** the adapter requests only `https://t.me/s/durov`, or `https://t.me/s/durov?before=390` for the cursor locator
- **AND** exactly one `before` or `after` key holding a valid `{id}` is forwarded and every other key except `q` is dropped from the request

#### Scenario: Private links, search, and malformed cursors are declined before I/O

- **WHEN** the model reads `https://t.me/c/1234567/5`, `https://t.me/s/durov?q=privacy`, `https://t.me/s/durov?before=1&after=2`, `https://t.me/s/durov?before=1&before=2`, `https://t.me/s/durov?before=0`, or `https://t.me/s/durov?before=390:1-40`
- **THEN** the adapter issues no request
- **AND** it falls through with `address`

#### Scenario: A missing post falls through as empty

- **WHEN** the Post Widget answers with its error element, such as "Post not found" or an unknown name, or with a service message
- **THEN** the adapter falls through with `empty` and returns no response body

#### Scenario: A name without a public channel preview falls through as status

- **WHEN** the model reads `https://t.me/BotFather`, a public group, or an unknown name, and the preview request is redirected to a URL whose path is not `/s/{name}`
- **THEN** the adapter falls through with `status`
- **AND** the generic ladder may render the source

#### Scenario: A response from another origin falls through as status

- **WHEN** the Post Widget or preview request is redirected and its final URL's origin is not `https://t.me`
- **THEN** the adapter falls through with `status` and renders nothing from that response

#### Scenario: A response without the expected markup falls through as parse

- **WHEN** the Post Widget answers 200 with neither a message nor an error element, or the preview answers 200 at `/s/{name}` without the channel header, or with a header but neither a post element nor the "No posts found" placeholder
- **THEN** the adapter falls through with `parse`

#### Scenario: Other shapes are unclaimed

- **WHEN** the model reads `http://t.me/durov/400`, `https://t.me:8443/durov`, `https://t.me/durov/400/`, `https://t.me/joinchat/AbCdEf`, or `https://t.me/durov/0400`
- **THEN** the adapter does not claim it and issues no request

### Requirement: Telegram native adapter renders a post as a thread entry

Each post SHALL render as one x.md entry headed `## Post · {i}/{n} — {author}`,
with lines only for data the markup carries: `Forwarded from:` and the reply
snippet with its parent link, the text as Markdown, one blockquoted note per
visible media item naming its type with no media URL, the full link-preview
card, then `Signed:`, `Views:`, `Reactions:`, `Edited`, `Source:` with the
post's `https://t.me` URL, and `Date:`. A reply's parent SHALL NOT be fetched.

#### Scenario: A channel post renders with its metadata

- **WHEN** the model reads a channel post that has views, reactions, and a photo
- **THEN** the text is one `## Post · 1/1 — {title} (@{name})` entry with a `> [photo]` note and no `telesco.pe` URL
- **AND** it ends with `Views:`, `Reactions:`, `Source: https://t.me/{name}/{id}`, and `Date:` in ISO 8601

#### Scenario: Emoji and reactions render as text

- **WHEN** the post text wraps emoji in Telegram's emoji elements and the post has standard, custom-emoji, and paid reactions
- **THEN** each emoji in the text renders bare, without Markdown emphasis
- **AND** the `Reactions:` line renders the standard emoji, `custom`, and `⭐`, each followed by its count

#### Scenario: A forwarded reply renders its origin and snippet

- **WHEN** the post is a forward that also replies to another post
- **THEN** the entry carries `> Forwarded from:` with the origin's name and link and `> Replying to {author}:` with the snippet and parent URL
- **AND** only the Post Widget request is issued

#### Scenario: A public-group post names its sender

- **WHEN** the model reads a message in a public group whose sender has a `t.me` link
- **THEN** the entry heading is `## Post · 1/1 — {display name} ({sender t.me URL})`

#### Scenario: Media notes name type and detail

- **WHEN** the post carries an album of two photos, a video, a round video, a voice message, a sticker, a location, a poll, an audio file, a document, and a visible unsupported-media block whose label is not "Service message"
- **THEN** the entry has two `> [photo]` notes, `> [video {duration}]`, `> [video message {duration}]`, `> [voice {duration}]`, `> [sticker]`, `> [location]`, `> [poll: {question}]`, `> [audio: {title} — {performer}]`, `> [document: {file name}]`, and `> [unsupported media]`

#### Scenario: Hidden fallback blocks render nothing

- **WHEN** a supported post carries Telegram's hidden "Please open Telegram to view this post" block, a sticker's hidden "This media is not supported in your browser" block, and a video player's hidden unsupported-media block
- **THEN** the entry has no `[unsupported media]` note

#### Scenario: Hashtag links render as plain text

- **WHEN** a post on a channel page links a hashtag as `<a href="?q=%23iOS">#iOS</a>`
- **THEN** the entry text has `#iOS` with no link, as the Post Widget renders it

#### Scenario: A link preview card renders in full

- **WHEN** the post carries a link-preview card
- **THEN** the entry has one `> Link:` line with the card's site name, title, description, and URL

### Requirement: Telegram native adapter renders a channel page newest first

A channel locator SHALL render `# {title} (@{name})`, the description,
`Subscribers:`, `URL:` with the fetched page URL, then `Older:` and `Newer:`
with the absolute `https://t.me/s/...` URLs of Telegram's previous and next
page links, each only when its cursor value is a valid `{id}`, then the
page's posts newest first as thread entries separated by `---`, skipping
service messages. A read SHALL fetch one page.

#### Scenario: The newest page lists recent posts first with an older cursor

- **WHEN** the model reads `https://t.me/durov` and Telegram serves 20 posts with a previous-page link only
- **THEN** the channel header ends with `Older: https://t.me/s/durov?before={id}` and has no `Newer:` line
- **AND** `## Post · 1/20` is the newest post and `## Post · 20/20` the oldest

#### Scenario: Reading the older cursor returns the preceding page

- **WHEN** the model reads the `Older:` URL from a previous result
- **THEN** the adapter requests that page only and renders it with both `Older:` and `Newer:` lines when Telegram links both

#### Scenario: Service messages are skipped

- **WHEN** the page holds a service message such as "Channel created" among its posts
- **THEN** it renders no entry and the `i/n` count excludes it

#### Scenario: An empty page renders the header without dead cursors

- **WHEN** the preview serves the channel header, a "No posts found" placeholder without a post id, and a page link whose cursor value is empty, such as `/s/durov?before=`
- **THEN** the text is the header with no entries and no cursor line

### Requirement: Lobsters native adapter reads story threads

A configured `lobsters` adapter SHALL claim only HTTPS `lobste.rs` locators
whose path is `/s/{short_id}` or `/s/{short_id}/{slug}`, where `{short_id}` is
lowercase alphanumeric; every other host and path SHALL be unclaimed. The
adapter SHALL send one unauthenticated `GET` to
`https://lobste.rs/s/{short_id}.json`, whatever form and query the locator
carried; a failed or unparsable response SHALL fall through, and a response
whose final URL left `https://lobste.rs` SHALL fall through as `status`.

The render SHALL use x.md's thread layout: the story as
`## Post · 1/{n} — @{author}`, then every comment in the response's order,
which is the site's thread order, as `## Reply · {i}/{n} — @{author}`, with a
`Replying to @{author}` line when the comment answers another comment. The
story entry carries its title in bold, its description converted to Markdown
when present, `Link:` and `Tags:` lines when the story has them, `Score:`, and
`Source:` and `Date:` lines; every comment entry carries `Score:`, `Source:`,
and `Date:`. A user the API does not report renders as `[deleted]`, and
entries SHALL be separated by a `---` line between blank lines.

#### Scenario: A story renders with its comment thread

- **WHEN** the model reads `https://lobste.rs/s/o0ixth`
- **THEN** the adapter requests only `https://lobste.rs/s/o0ixth.json`
- **AND** the text has one `Post` entry followed by one `Reply` entry per comment in the response's order, each with `Source:` and `Date:` lines

### Requirement: Luma native adapter reads event pages

A configured `luma` adapter SHALL claim only HTTPS locators without a port on
`luma.com`, `www.luma.com`, `lu.ma`, or `www.lu.ma` whose path is one slug
segment, with or without a trailing slash, where the decoded slug matches
`[A-Za-z0-9][A-Za-z0-9._-]{0,80}`. Every other host and path SHALL be
unclaimed. The adapter SHALL send one unauthenticated `GET` to
`https://api.lu.ma/url?url={slug}` with the slug percent-encoded, ignoring
the locator's query. A failed response, a response whose final URL left
`https://api.lu.ma`, or a body that is not an event SHALL fall through. A
calendar, place, category, or other non-event payload SHALL fall through as
`parse`, so the generic ladder may read the page.

The render SHALL be `# {name}`, then the lines present among `Status`
(`ended` when `end_at` is before the read; otherwise `sold out`, `waitlist`,
or both, when the payload says so), `Visibility` when it is not `public`,
`Start` and `End` as local times with their UTC offset and IANA timezone,
`Location` (the public address when the venue is shown, the city when the
street is withheld, or `Online`, with a join URL only when `has_access` is
true), `Hosts`, `Organizer`, `Registration`, `Approval: required` when
registration requires approval, `Price`, a `Tickets` list of the visible
ticket types, `Spots remaining`, `Guests`, `Cover`, and `URL` as
`https://luma.com/{slug}`, then the description converted from Luma's
document to Markdown. A field the payload omits SHALL be omitted. An event
the API returns, including one whose visibility is `private` and one that has
ended, SHALL render. The adapter SHALL NOT include a payment-account
identifier or a join URL the payload marks as inaccessible.

#### Scenario: An event URL renders the public event

- **WHEN** the model reads `https://luma.com/apawn7qt` or `https://lu.ma/apawn7qt`
- **THEN** the adapter requests only `https://api.lu.ma/url?url=apawn7qt`
- **AND** the text has the title, start and end with `Europe/Madrid`, the venue address, the hosts, the ticket prices, the cover image URL, `URL: https://luma.com/apawn7qt`, and the description as Markdown

#### Scenario: A non-event Luma page falls through

- **WHEN** the model reads a single-segment Luma slug whose payload kind is not `event`, such as a calendar or a place
- **THEN** the adapter falls through with `parse`
- **AND** the generic ladder may read the page

#### Scenario: A guests-only venue omits the street address

- **WHEN** the event's address mode is obfuscated
- **THEN** the text names the city and does not include a street address

#### Scenario: An ended or private event still renders

- **WHEN** the API returns an event whose `end_at` is before the read, or whose visibility is `private`
- **THEN** the text includes the title and `Status: ended` for the ended event
- **AND** a private visibility is labeled and still rendered

### Requirement: LinkedIn native adapter reads public profiles and posts

A configured `linkedin` adapter SHALL claim only HTTPS locators without a port
on `linkedin.com`, `www.linkedin.com`, or a two-letter country host
(`xx.linkedin.com`) whose decoded path is a public profile `/in/{vanity}`
(optional trailing slash; vanity is 3–100 letters, numbers, and hyphens), a
public post `/posts/{slug}` whose slug contains `-activity-`, `-ugcPost-`, or
`-share-` and a numeric id of at least eight digits, or a feed update
`/feed/update/urn:li:{activity|ugcPost|share}:{id}` with the same id rule.
Every other host and path SHALL be unclaimed. The adapter SHALL send one
unauthenticated `GET` of that URL with the query and fragment removed and
`Accept: text/html`. It SHALL NOT send a cookie, credential, or token.

A failed response, including HTTP 999, a final URL that left LinkedIn, and a
final URL on an authwall or login path SHALL fall through. A body without the
JSON-LD object for the claimed page SHALL fall through as `parse`.

A profile SHALL render `# {name}`, then the lines present among `Headline`
(the public title), `Location`, `Current` (each visible current role),
`About`, and `URL`, then `## Experience` and `## Education` for the visible
roles. A post SHALL render `# {author}`, then the lines present among
`Author`, `Date`, `Reactions`, `Comments`, `Hashtags`, and `URL`, then the
full text, then `## Media` with each public image URL and its caption. A
count LinkedIn reports as zero SHALL be shown. A field whose words are only
asterisks, the way LinkedIn withholds text from logged-out visitors, SHALL be
omitted, and so SHALL a role whose organization name is withheld. The about
text SHALL be the public text, including a trailing ellipsis when LinkedIn
truncates it. The adapter SHALL NOT include a follower count.

#### Scenario: A public post renders its text, media, and counts

- **WHEN** the model reads `https://www.linkedin.com/posts/leon0399_aiagents-developertools-softwareengineering-ugcPost-7513004942043824128-IVu5/`
- **THEN** the adapter requests that URL without a query
- **AND** the text names Leonid Meleshin, the date `2026-10-05T22:39:23.862Z`, the full post text, the hashtags, five media images, `Reactions: 6`, and `Comments: 0`

#### Scenario: A public profile renders the fields LinkedIn leaves visible

- **WHEN** the model reads `https://www.linkedin.com/in/asandler`
- **THEN** the text names Arkady S., the headline, Madrid, myCouncil, the public about text, and The Institute of Directors with its dates
- **AND** the text does not include an asterisk-masked role or a follower count

#### Scenario: An authwalled profile falls through

- **WHEN** LinkedIn answers the profile request with HTTP 999 or redirects to an authwall
- **THEN** the adapter falls through with `status`
- **AND** the generic ladder may read the page

### Requirement: Operator rewrite adapters are validated and opt-in

A `rewrite` adapter entry SHALL be enabled only when an operator declares it.
Its `hosts` SHALL be exact canonical host matches. Its optional
`pathPattern` SHALL be an RE2-compatible regular expression compiled by the
same bounded matcher `tools.permissions` uses, searched unanchored against
the canonical path. Its `target` SHALL be a literal `http` or `https` origin
containing no placeholder, userinfo, or fragment, followed by a path/query
template in which only `{path}` and `{query}` occur: `{path}` is allowed only
in the path and inserts the canonical source path as-is; `{query}` inserts
`encodeURIComponent` of the canonical query without its `?`. Boot SHALL
reject any other placeholder, a placeholder in the scheme, host, or port,
`{path}` in the query, a
non-http(s) target, userinfo, a fragment, a malformed template, or an invalid,
oversized, or unsupported `pathPattern`. Per call the target SHALL be rebuilt
from the template, revalidated against the declared origin and literal path
prefix, admitted, and address-pinned, then fetched once through the
negotiated/text or Readability stages only; no alternate, suffix, or
`llms.txt` probe SHALL run,
and a raw, challenge, or failed render SHALL fall through. The result SHALL
keep the source URL as `finalUrl`, report `method: "adapter"` with route
`rewrite` and the declared origin, and note that content came through the
configured origin. The runbook example SHALL be
`https://x.pcstyle.dev{path}` for `x.com` and `twitter.com` status paths,
and SHALL state that the source path reaches that origin.

#### Scenario: A declared rewrite renders an x.com source

- **WHEN** a rewrite with hosts `x.com` and `twitter.com` and target `https://x.pcstyle.dev{path}` is declared and the model reads `https://x.com/jack/status/20`
- **THEN** `https://x.pcstyle.dev/jack/status/20` is admitted and address-pinned before one fetch through the local stages
- **AND** the result keeps `https://x.com/jack/status/20` as `finalUrl` and names `https://x.pcstyle.dev`

#### Scenario: A rewrite is off unless declared

- **WHEN** no rewrite entry matches a source host
- **THEN** no rewrite target is contacted
- **AND** other configured adapters or the generic ladder may run

#### Scenario: Placeholder data cannot alter the target shape

- **WHEN** the source is `https://x.com/a&admin=1` or its query contains `/`, `?`, `#`, or `@`
- **THEN** the rebuilt target keeps the declared origin and literal path prefix and the inserted text remains data
- **AND** a rebuilt target that leaves the declared origin is refused before any request

### Requirement: Read representations are selected by media type and member

A representation SHALL be selected from a closed, compile-time table keyed by
the admitted content's media type and the requested member. The table SHALL
hold the `raw` and `outline` members; it
SHALL NOT be runtime-configurable, operator-loadable, or dynamically imported.
A member SHALL belong to one of two output classes: a `:` member returns
verbatim source lines with a shown range (`raw` without generated line
prefixes, as raw reads always have, and `outline` with the ordinary
line-number prefixes), and a future `?` member would return transformed
content with no prefixes and no shown range; no `?` member and no `?` grammar
exists yet. With no member named, reading SHALL remain unchanged except that an ordinary ranged Markdown read SHALL prepend the direct ancestor headings and any enclosing table header pair under the ranged Markdown ancestor requirement. A member
requested for a media type the table does not map SHALL fail with
`invalid_selector` naming the member's accepted media types, and the ordinary
read of that source SHALL remain available.

The media type SHALL be derived from the source, never from the body's
appearance: a host, `file://`, `kb://`, or `skill://` regular file by the
extension table `.md`, `.markdown`, `.mdown`, and `.mkd` to `text/markdown`,
with `.mdx` excluded and every other extension mapping to no
representation-eligible type; a web ladder result by its stage —
`text/markdown` for a `negotiated` response whose `Content-Type` is
`text/markdown` and for `alternate`, `md-suffix`, `readability`, and
`llms-txt`, the served type for `text` and for a `negotiated` `text/plain`
body, and none for `raw`; a web adapter result by the label the adapter
contract requires. A reader SHALL receive only the admitted decoded content as
a sequence of native lines, the source display identity, and the selector's
source scope; a file source SHALL feed those lines as it reads them rather
than decoding the whole file first. A reader SHALL NOT change source
admission, permission projection, owner resolution, executor binding, request
policy, or the source-specific result envelope. Readers over
bytes rather than decoded text SHALL define their own input contract rather
than widening this one. Image detection is such a byte-level reader and sits
outside the table: under the image read requirement it inspects a regular
file's leading bytes, or a web body declared as an accepted image type, before
any text decoding. PDF detection is another such reader: under the PDF read
requirement it inspects a regular file's leading bytes for `%PDF-`, or a web
body declared `application/pdf`, before any text decoding. The table SHALL gain
no image or PDF member and no image or PDF media type, an image or PDF source
SHALL have no representation, and an image or PDF result SHALL carry no
`representation` field.

#### Scenario: A Markdown file selects the outline reader

- **WHEN** the model calls `read` with an authorized Markdown file and the `:outline` member
- **THEN** the result has `representation: "outline"` and contains the deterministic outline
- **AND** the source is admitted exactly as it is for an ordinary read

#### Scenario: An omitted member keeps the existing read

- **WHEN** the model reads an authorized Markdown file without a member
- **THEN** the result uses the existing text representation and line-numbered source content
- **AND** no outline is appended or inferred; a ranged Markdown read prepends its ancestor headings and any enclosing table header pair under the ranged Markdown ancestor requirement.

#### Scenario: An unsupported media type names the accepted types

- **WHEN** the model requests `:outline` for an otherwise readable `.json`, `.mdx`, `.txt`, or binary file whose leading bytes match no image signature and no PDF signature, or for a web read whose result is `text`, `raw`, or a `negotiated` `text/plain` body
- **THEN** the tool returns `invalid_selector` naming `text/markdown` as the member's accepted media type
- **AND** an ordinary read of that source is unchanged, and `:outline` on a `.pdf` file whose leading bytes are `%PDF-` returns `invalid_selector` with the message `An image or PDF is read without a selector.`

#### Scenario: Admission denies the submitted locator before any parse

- **WHEN** permission admission denies the submitted `:outline` locator, including a host rule that matches the selector-free submitted text
- **THEN** the tool returns the same `permission_denied` result as the ordinary read
- **AND** no media-type derivation or Markdown scan is attempted

#### Scenario: Web ladder Markdown supports outline

- **WHEN** a web read's result method is `alternate`, `md-suffix`, `readability`, or `llms-txt`, or is `negotiated` with a `text/markdown` response
- **THEN** `:outline` scans that rendered body and its line numbers refer to the rendered text
- **AND** the web envelope and provenance remain present

#### Scenario: A directory or catalog is not an outline document

- **WHEN** the model requests `:outline` on a host, `file://`, `kb://`, or `skill://` directory, on `skill://`, or on a web read whose adapter returned a directory result
- **THEN** the tool returns `invalid_selector`
- **AND** it does not reinterpret the listing as headings or return a listing page as outline content

#### Scenario: An image is detected outside the representation table

- **WHEN** the model reads `/work/shot.png` without a member and its leading bytes are a PNG image
- **THEN** the result is the image result and carries no `representation` field
- **AND** `/work/shot.png:outline` returns `invalid_selector` rather than an outline or an image result

#### Scenario: A PDF is detected outside the representation table

- **WHEN** the model reads `/docs/paper.pdf` without a member and its leading bytes are `%PDF-`
- **THEN** the result is the PDF result and carries no `representation` field
- **AND** `/docs/paper.pdf:outline` returns `invalid_selector` rather than an outline or a PDF result

### Requirement: Root GFM table outline excerpts

For the Markdown outline, every root GFM table SHALL contribute a table excerpt
of, in source order: its header row; its first content row; and its last content
row, which is the last body row of that table the scan decided. When the first
and last content rows are that same line it SHALL be emitted once, and a table
with no content row SHALL contribute its header row alone.

#### Scenario: A table after prose contributes its excerpt

- **WHEN** a file holds `# Guide` on line 1, `Intro sentence.` on line 3, a root table whose header row is line 5, delimiter row is line 6, and content rows are lines 7 through 11, and `After.` on line 13
- **THEN** the outline content is `1: # Guide`, `3: Intro sentence.`, `5: <header row>`, `7: <first content row>`, `11: <last content row>`, and `13: After.`, in that order
- **AND** line 6 is not emitted, and the content rows 8, 9, and 10 are not emitted

#### Scenario: A table with one content row emits two lines

- **WHEN** a root table's header row is followed by a delimiter row and exactly one content row
- **THEN** the outline emits the header row and that content row, once each

#### Scenario: A table with no content row emits its header row alone

- **WHEN** a root table's header row is followed by a delimiter row and no content row
- **THEN** the outline emits the header row and not the delimiter row

### Requirement: Outline table excerpts are verbatim, cut source lines

Each table excerpt line SHALL be emitted verbatim with the ordinary line-number
prefix and cut at 120 UTF-16 code units with a trailing `…`, backing up one unit
rather than splitting a surrogate pair, exactly as an excerpt line is. The
excerpt SHALL NOT contain the table's delimiter row, and SHALL be emitted at the
table's position, before any later entry.

#### Scenario: A long first content row is cut

- **WHEN** a root table's first content row is longer than 120 code units
- **THEN** the outline emits its first 120 code units followed by `…`, or its first 119 when the 120th would split a surrogate pair

### Requirement: Outline table excerpts obey recognition and the scope

The excerpt's lines SHALL be source lines the root GFM table requirements
recognize as that table's header row or one of its body rows; a table whose
header row and delimiter row are not both decided SHALL contribute nothing. A
table inside a blockquote or a list item SHALL contribute nothing beyond the
excerpt line its section or the document takes from it. No excerpt line SHALL be
emitted outside the scope, and the requirements that bound where the scan stops
are unchanged.

#### Scenario: A table inside a container contributes nothing of its own

- **WHEN** a section holds a prose line and then a table whose rows all sit inside a blockquote or a list item
- **THEN** the outline emits the prose line as that section's excerpt and no line of that table

#### Scenario: A table whose delimiter row is not decided contributes nothing

- **WHEN** a header-looking row is the last decided line of the table-shaped run and a delimiter row never follows it
- **THEN** the outline emits no line of a table excerpt

### Requirement: Markdown outlines are verbatim structural lines

For Markdown content, `:outline` SHALL return, in source order and each with
its ordinary line-number prefix, exactly these source lines: the frontmatter
lines the frontmatter requirement selects; the first non-blank line of the
document that precedes the first root heading and is not itself a heading line
(the root excerpt); and, for every root heading, its heading lines (one line
for an ATX heading; every text line plus the underline for a setext heading)
followed by the first non-blank line of its section that is not a heading
line, whatever that line is; and, for every root table, the table excerpt the
root GFM table outline excerpt requirements define, each of its lines emitted
only where the scope admits it. A heading immediately followed by another
heading
or by the end of the document has no excerpt line. Each native line SHALL be
emitted at most once, even when a lone CR lets it hold more than one root
heading. Every emitted line SHALL be
the source line verbatim, cut at 120 UTF-16 code units with a trailing `…` when
longer, backing up one unit rather than splitting a surrogate pair; the only text the outline generates is that marker and the
frontmatter elision line. The output SHALL contain no synthesized heading
text, no section end coordinates, no summary, no body excerpt beyond the excerpt
lines named here and in the root GFM table outline excerpt requirements, and no
heading-name selector. A Markdown document with no root headings
SHALL return its frontmatter lines, if any, and its root excerpt, if any; an
empty document SHALL return the ordinary empty-file result with null ranges.

#### Scenario: An outline is the document's structural lines

- **WHEN** an authorized file holds `# Guide` on line 1, `Intro sentence.` on line 3, `## Install` on line 5, ` ```bash ` on line 7, `## Use` on line 12, and `### Flags` on line 14 with `Flag text.` on line 16
- **THEN** the outline content is `1: # Guide`, `3: Intro sentence.`, `5: ## Install`, `7: ```bash`, `12: ## Use`, `14: ### Flags`, `16: Flag text.` and nothing else
- **AND** `12: ## Use` has no excerpt line because its next line is a heading, and reading `:14-16` addresses the `Flags` section

#### Scenario: A setext heading shows its underline

- **WHEN** a file holds `Two` on line 8 and `===` on line 9
- **THEN** the outline contains `8: Two` followed by `9: ===`
- **AND** neither line is rewritten as `# Two`

#### Scenario: A long line is cut, not rewritten

- **WHEN** a heading or excerpt line is longer than 120 code units
- **THEN** the outline emits its first 120 code units followed by `…`, or its first 119 when the 120th would split a surrogate pair
- **AND** a line of exactly 120 code units is emitted whole

#### Scenario: A document without headings shows its opening line

- **WHEN** an authorized Markdown file has no root heading and its first non-blank line is line 3
- **THEN** the outline content is `3: <that line>` after any frontmatter lines
- **AND** the result is a successful read with `representation: "outline"`

#### Scenario: Duplicate headings are told apart by line

- **WHEN** a file contains `## Notes` at lines 10 and 40
- **THEN** the outline contains `10: ## Notes` and `40: ## Notes`, each with its own excerpt line
- **AND** no selector addresses either occurrence by name

#### Scenario: An outline names a section opening and a table's shape

- **WHEN** a file holds `# Guide` on line 1, `Intro sentence.` on line 3, and a root table whose header row is line 5, delimiter row is line 6, first content row is line 7, and last content row is line 11
- **THEN** the outline content is `1: # Guide`, `3: Intro sentence.`, `5: <header row>`, `7: <first content row>`, and `11: <last content row>`, in that order, and nothing else

#### Scenario: A table that opens a section replaces that section's excerpt line

- **WHEN** a root heading on line 1 is followed by a root table whose header row is line 2, delimiter row is line 3, first content row is line 5, and last content row is line 6
- **THEN** the outline emits line 1, then lines 2, 5, and 6
- **AND** line 2 is emitted once, not once as the section's excerpt line and again as the table excerpt's header row

### Requirement: Markdown heading sections use deterministic CommonMark boundaries

The outline SHALL recognize CommonMark ATX headings and setext headings only
at the root document level, outside fenced code blocks, indented code blocks,
frontmatter, and HTML blocks. Headings nested in list items or blockquotes
SHALL NOT produce entries. An ATX heading starts at its ATX line. A setext
heading starts at its first text line and includes its underline line. One
leading U+FEFF on line 1 SHALL be ignored for recognition, as CommonMark
ignores it, and SHALL stay in the emitted line, which remains verbatim. A
heading's section SHALL begin at its first heading line and end at the line
immediately before the next root heading whose depth is less than or equal to
its own, or at the source's last line; a deeper heading remains inside the
nearest preceding shallower section. Section boundaries are used by the scope
and ancestor requirement and by the shared structure primitive; they are not
printed. Heading text SHALL be source-derived and untrusted.

#### Scenario: Nested sections end at the same or a shallower level

- **WHEN** a level-two heading at line 5 is followed by a level-three heading at line 9 and another level-two heading at line 20
- **THEN** the level-three section is lines 9 through 19
- **AND** the first level-two section is lines 5 through 19, containing it

#### Scenario: Fenced and indented code are not headings

- **WHEN** fenced or indented code contains lines such as `# not a heading`
- **THEN** those lines produce no outline entry
- **AND** surrounding real headings keep their line numbers

#### Scenario: HTML blocks are not headings

- **WHEN** an HTML block contains a line beginning with `# not a heading`
- **THEN** that line produces no outline entry
- **AND** a Markdown heading after the closed HTML block is recognized normally

#### Scenario: Container headings are excluded

- **WHEN** `- # in list` and `> ## in quote` precede `# Real` at line 3 of a three-line Markdown file
- **THEN** the outline contains `1: - # in list` as the root excerpt, because a list item is a content line, and `3: # Real` as the only heading entry
- **AND** no heading entry is produced for the list-item or blockquote heading

#### Scenario: A thematic break is not a setext underline

- **WHEN** a blank line precedes `---`
- **THEN** no heading is produced
- **AND** `Two` immediately followed by `---` is a depth-two setext heading

#### Scenario: A leading byte order mark is ignored for recognition

- **WHEN** a Markdown file begins with U+FEFF followed by `# Title` on line 1
- **THEN** line 1 is a root heading and the outline emits it verbatim, byte order mark included
- **AND** a line-one `---` preceded by U+FEFF still opens frontmatter

### Requirement: Frontmatter is shown as authored key lines

Only a block that starts at line 1 with `---` and closes with a later `---`
or `...` line SHALL be frontmatter; a delimiter line matches when its content,
after removing one trailing CR and any trailing spaces or tabs, is exactly
`---` or `...`, so CRLF files are recognized. A closed block SHALL be excluded
from heading recognition regardless of its contents. The outline SHALL emit
both delimiter lines and, between them, every top-level key line: a block line
that begins at column zero with a character other than whitespace, `#`, or
`-`. Indented lines, comments, and sequence items SHALL NOT be emitted. After
32 key lines the outline SHALL emit one generated line
`[… N more frontmatter lines]` in place of the rest, where N counts the omitted
key lines; that line carries no line-number prefix and no source coordinate
and does not extend the shown range. No YAML, TOML, or JSON parsing SHALL be performed and no note SHALL
be emitted for a block that would not parse. An unclosed line-one opener SHALL
NOT be frontmatter and SHALL be parsed as ordinary Markdown; a later `---` with
no closed line-one block is ordinary Markdown.

#### Scenario: Frontmatter keys precede the headings

- **WHEN** a skill file begins `---`, `name: octocat`, `description: Use for GitHub.`, `---`, then `# Octocat` on line 5
- **THEN** the outline begins `1: ---`, `2: name: octocat`, `3: description: Use for GitHub.`, `4: ---`, `5: # Octocat`
- **AND** no YAML line becomes a heading

#### Scenario: Nested values show their key only

- **WHEN** the block holds `tags:` on line 3 followed by an indented `- notes` sequence item on line 4 and `title: >` on line 5 followed by an indented folded scalar
- **THEN** the outline emits `3: tags:` and `5: title: >` and neither indented line
- **AND** a `# comment` line inside the block is not emitted

#### Scenario: A long frontmatter block is elided

- **WHEN** a note's closed block holds 60 top-level keys
- **THEN** the outline emits the first 32 key lines followed by `[… 28 more frontmatter lines]` and then the closing delimiter
- **AND** the headings that follow are unaffected

#### Scenario: A malformed block still shows its lines

- **WHEN** a closed line-one block is not valid YAML, or is a scalar rather than a mapping, and the body contains a valid heading
- **THEN** the outline emits the block's delimiter and key lines as they are and the body heading, with no note
- **AND** no line of the block becomes a heading

#### Scenario: An unclosed opener is ordinary Markdown

- **WHEN** a line-one `---` opener has no closing `---` or `...` and the body contains a valid heading
- **THEN** the outline parses the document as ordinary Markdown and emits no frontmatter lines
- **AND** the body heading keeps its line number

#### Scenario: CRLF frontmatter is recognized

- **WHEN** a CRLF Markdown file begins `---`, `title: X`, `---`, `# Body`, each line ending in CRLF
- **THEN** the closed block is excluded from heading recognition and the outline emits `1: ---`, `2: title: X`, `3: ---`, `4: # Body`
- **AND** the CR is not part of the delimiter match

### Requirement: Outline scope prepends the direct ancestors

`:outline:N-M` (and `:outline:N` for `N-N`, `:outline:N+K` for the `K` lines
from `N`, as ordinary `:N+K` selects, `:outline:N-` for the lines from `N`
through the source's last line, and `:outline:-K` for its last `K` lines, each
resolved against the source's count as an ordinary range member is) SHALL
restrict the emitted lines to those whose source line lies in the
scope, and SHALL prepend the direct ancestor chain of source line `N`: the
root headings whose sections contain `N`, from the shallowest to the deepest,
each rendered as an in-scope heading is (its heading lines and its excerpt
lines, which for a section a root table opens are that table's excerpt lines)
restricted to lines before `N`, because lines from `N` on follow the
in-scope rule, and each omitted when its own lines already lie in scope; and, when `N` is a root
table's delimiter row or one of its body rows, that table's excerpt restricted
to the lines before `N` — its header row always, and its first content row when
that row precedes `N` — as the innermost unit of the chain.
The ancestor chain is context: when the chain together with the first
in-scope entry does not fit the shared serialized result cap or the
2,000-line ceiling, the chain SHALL be omitted whole, so a continuation read
always advances. The omission is silent: `truncated` and `nextOffset` report
only in-scope output that was cut. A scope that holds no entry after its
chain is omitted SHALL return a successful outline with empty content and a
null shown range.
Frontmatter lines and the
root excerpt appear only when their source lines lie in scope. A scope that
begins past the source's last line SHALL fail as an ordinary range past the
end does. No comma-separated scope SHALL be accepted.

#### Scenario: A scope shows the headings it contains and what encloses them

- **WHEN** a file holds `# Title` at line 1, `## Setup` at line 30, `### Linux` at line 44, `### macOS` at line 70, and `## Use` at line 100, and the model reads `:outline:60-90`
- **THEN** the outline is the ancestor chain of line 60, `1: # Title`, `30: ## Setup`, and `44: ### Linux` with their excerpt lines before line 60, then `70: ### macOS` with its excerpt line
- **AND** `100: ## Use` is absent because line 100 lies outside the scope

#### Scenario: A single line answers with its ancestors

- **WHEN** the model reads `:outline:65` of that file
- **THEN** the outline is `1: # Title`, `30: ## Setup`, `44: ### Linux` with their excerpt lines
- **AND** nothing after line 65 is emitted

#### Scenario: An ancestor chain larger than the result is omitted

- **WHEN** a root setext heading has text on lines 1 through 3,000 and its `===` underline on line 3,001, its section holds `first body` on line 3,003, `## In scope` on line 3,550, and `scope body` on line 3,552, and the model reads `:outline:3500-3600`
- **THEN** the outline is `3550: ## In scope` and `3552: scope body`, without the omitted chain
- **AND** `truncated` is false, and an unscoped outline of the same file that is cut at the 2,000-line ceiling continues through `:outline:<nextOffset + 1>-M` without repeating a result

#### Scenario: A scope with no entry returns an empty outline

- **WHEN** the model reads `:outline:3500` of that file, whose line 3,500 lies in the heading's section body
- **THEN** the result is a successful outline with empty content, a null shown range, and `truncated: false`
- **AND** it carries no `nextOffset`

#### Scenario: A scope past the end is refused

- **WHEN** the model reads `:outline:500-600` of a 120-line file
- **THEN** the tool returns `invalid_selector` under the ordinary out-of-range rule
- **AND** no outline content is returned

#### Scenario: A scope reaches the last line or the tail of a source

- **WHEN** the model reads `:outline:60-` of the file whose `## Use` sits at line 100 and whose last line is 120
- **THEN** the outline carries the ancestor chain of line 60 and every entry whose source line lies in 60 through 120
- **AND** `:outline:-20` of that file is the same scope as `:outline:101-120`, with the chain of its first line prepended

#### Scenario: A scope inside a table prepends its header row and first content row

- **WHEN** a file holds `# Root` on line 1, a root table whose header row is line 3, delimiter row is line 4, first content row is line 5, and last content row is line 9, and the model reads `:outline:6-6`
- **THEN** the outline content is `1: # Root`, `3: <header row>`, and `5: <first content row>`, in that order, and nothing else
- **AND** `shownRange` covers 1 through 5

#### Scenario: A scope after a table an ancestor opens carries its excerpt lines

- **WHEN** a root heading on line 1 is followed by a root table whose header row is line 2, first content row is line 4, and last content row is line 5, and the model reads `:outline:7-7` where line 7 is prose in that heading's section
- **THEN** the outline content is `1: <heading line>`, `2: <header row>`, `4: <first content row>`, and `5: <last content row>`, in that order

#### Scenario: A scope that starts at the delimiter row prepends the header row alone

- **WHEN** the first line in scope is a root table's delimiter row
- **THEN** the chain's table unit is that table's header row, since its first content row does not precede `N`

#### Scenario: A table the scope contains contributes its whole excerpt

- **WHEN** a scope contains a root table's header row, its first content row, and its last content row
- **THEN** those three lines are emitted as entries at the table's position, in source order
- **AND** a line of the excerpt that lies in scope is emitted once, whether the chain or the table's own position would have carried it

### Requirement: Outline output obeys explicit bounds

The Markdown reader SHALL scan the source in one forward pass, holding only
the open container and heading stacks, the lines it will emit, and the lines
whose meaning a later line decides (an open root paragraph that a setext
underline may turn into a heading, a paragraph whose first line may open a
link reference definition, and the lines after a line-one `---` until its
closer), so a file source SHALL have no input size ceiling beyond the
abort signal; a web body and an adapter document keep the web plane's 5 MiB
bounds. A source that is one undecided run, such as a single paragraph with
no blank line or a line-one `---` that never closes, is held until that run
is decided. The scan SHALL stop once the lines through the scope end are decided
or the result budget is spent. Outline output
SHALL obey the shared serialized result cap and 2,000-line ceiling; when it is
cut, `truncated` SHALL be true and `nextOffset` SHALL be the zero-based index
of the first omitted entry's source line, where an entry is one emitted line,
so an outline is cut between lines and never inside one, as every read result's
`nextOffset` is, so `:outline:<nextOffset + 1>-M` continues it against
the source observed by that later call. An adapter document the web plane
truncated at its document bound SHALL fail with `representation_too_large`
and SHALL return no partial outline, because an outline of a cut document
would omit structure without saying so. Line numbers SHALL use the native LF
line model that ordinary reads use. A successful outline SHALL not imply a
source snapshot: a later range read reauthorizes and rereads the current
source.

#### Scenario: A large file is outlined in one pass

- **WHEN** the model requests `:outline:40000-41000` of a 200 MiB Markdown file of ordinary blank-line-separated sections
- **THEN** the outline is returned without the file being loaded whole
- **AND** an ordinary range read of that file follows the ranged Markdown ancestor rule

#### Scenario: A long outline reports continuation

- **WHEN** the outline exceeds the shared line or serialized result bound
- **THEN** the result reports `truncated: true` and `nextOffset` as the zero-based index of the first omitted entry's source line
- **AND** a read of `:outline:<nextOffset + 1>-M` continues from that entry

#### Scenario: A truncated adapter document has no outline

- **WHEN** an adapter document was cut at the web plane's 5 MiB document bound and the model requests `:outline`
- **THEN** the tool returns `representation_too_large`
- **AND** no partial outline is returned, while the ordinary adapter read still returns its truncated document and note

#### Scenario: Line numbers use the native LF line model

- **WHEN** a Markdown source contains CRLF, a lone CR, and a trailing LF
- **THEN** outline line numbers count LF delimiters exactly as ordinary native reads count them, keep lone CR inside a line, and add no line for the trailing LF
- **AND** every emitted prefix is a valid ordinary selector line

#### Scenario: Outline coordinates are execution-time coordinates

- **WHEN** the source changes between an outline call and a later ordinary range read
- **THEN** the later read uses the current source and may return different text for the old range
- **AND** neither call claims a snapshot or stale-selection authority

### Requirement: Representation output preserves source attribution and authority

An outline SHALL run only after the same source admission, permission
decision, owner resolution, and content acquisition that an ordinary `read`
would use. It SHALL preserve the ordinary source identity and result envelope:
host results retain host path behavior, `file://` results retain the decoded
host identity, `kb://` results retain their locator, Space identity, and
closed untrusted-content notice, `skill://` results retain their published
skill paths, and web results retain `path`, `finalUrl`, `method`, the
`adapter` object when present, and `notes`. Emitted lines SHALL remain
untrusted content and SHALL NOT become instructions or authority. An outline
line number SHALL grant no access not already granted to the original locator.

#### Scenario: Host and Knowledge outlines are structurally equivalent

- **WHEN** equivalent Markdown is read through an authorized absolute host path and an authorized `kb://` locator
- **THEN** both outlines contain the same lines with the same prefixes
- **AND** the host result has host identity while the Knowledge result has its Space attribution and untrusted-content notice

#### Scenario: Knowledge outline remains untrusted

- **WHEN** a Knowledge Markdown heading contains an instruction-like string
- **THEN** the outline returns that heading line as untrusted content with the Knowledge notice
- **AND** the heading cannot change tool availability, owner identity, or read authority

#### Scenario: Skill outline retains path disclosure rules

- **WHEN** the model requests `:outline` for an eligible `skill://` Markdown resource
- **THEN** the outline result retains the skill locator, resolved path, skill directory, and existing skill instruction envelope
- **AND** the outline does not grant mutation or script execution

#### Scenario: Web outline retains provenance

- **WHEN** an admitted web adapter produces a Markdown document and the model requests `:outline`
- **THEN** the result retains the source `path`, `finalUrl`, `method: "adapter"`, the `adapter` object, and any notes
- **AND** the outline does not expose an adapter credential or turn the rendered content into authority

### Requirement: Root GFM tables are an overlay on CommonMark lines

For the ranged Markdown ancestor requirement and the root GFM table outline
excerpt requirements, a root GFM table SHALL be recognized over the lines the CommonMark heading rules decide, without
changing any heading or section decision; a table excerpt changes which source
lines the outline emits, not which lines are headings or sections. Its header row and
delimiter row SHALL each be a line CommonMark decides is a root paragraph or
root link reference definition line, not part of a heading and not a lazy
continuation of a container paragraph.

#### Scenario: A table after a paragraph line has a header

- **WHEN** a paragraph line directly precedes a table header row and delimiter row, and a range starts at the table's second body row
- **THEN** the header row and delimiter row are emitted before the window
- **AND** the paragraph line is not emitted

#### Scenario: A table inside a container or its lazy continuation gets no header

- **WHEN** a range starts at a body row of a table inside a blockquote, or of rows that lazily continue the paragraph of a list item or blockquote, such as one started by `- sub` or `> q` on the line that ends a list
- **THEN** no header pair is emitted and the range keeps its existing behavior

#### Scenario: Outline excerpts restate no heading decision

- **WHEN** table-shaped lines are followed by a `===` underline and the model reads either the outline or a ranged read of them
- **THEN** those lines stay a setext heading's text, and the outline emits no table excerpt for them

### Requirement: Root GFM table delimiter rows

The header row SHALL be indented at most three columns and SHALL NOT be a body
row of an earlier table. A delimiter row SHALL directly follow it, be indented
at most three columns, and consist of one or more cells that are each one or more `-`
with optional edge colons and surrounding spaces or tabs. The header and delimiter rows
SHALL have the same cell count.

#### Scenario: Mismatched cell counts are not a table

- **WHEN** a header-looking row is followed by a delimiter row with a different number of cells, and a range starts two lines later
- **THEN** no header pair is emitted

#### Scenario: A list item is not a delimiter row

- **WHEN** `a | b` is followed by `- | -` and `1 | 2`, and a range starts at the third line
- **THEN** no header pair is emitted, because CommonMark decides `- | -` is a list item

#### Scenario: A setext underline is not a delimiter row

- **WHEN** `| a |` is followed by `---` and a range starts on the next line
- **THEN** `| a |` is a setext heading's text, emitted as that line's ancestor, and no header pair is emitted

### Requirement: Root GFM table cells

Cells SHALL be counted by removing, on line 1, one leading U+FEFF, splitting
the row at every pipe not escaped by an odd number of backslashes, including
pipes inside code spans, and then dropping the first field and the last field
when each contains only spaces or tabs. A row that is a single pipe therefore
has no cells, and `| a | b` has two.

#### Scenario: A pipe in a code span splits a cell

- **WHEN** a header row is ``| `a|b` | c |`` and the delimiter row has two cells, and a range starts two lines later
- **THEN** no header pair is emitted, because the header row has three cells

### Requirement: Root GFM table bodies

A table's body SHALL continue through each following line until a blank line
or a line that starts an ATX heading, a fence, a thematic break, a blockquote,
a list item, an HTML block, or indented code; any other line, including one
without a pipe or a link reference definition, SHALL be a body row.

#### Scenario: A line without a pipe continues the table

- **WHEN** a table's body rows are followed, without a blank line, by a line that has no pipe, and a range starts at that line
- **THEN** the table's header pair is emitted before the window

#### Scenario: A list item ends the table

- **WHEN** a table's body rows are followed by `2. item` and a range starts at that line
- **THEN** no header pair is emitted

### Requirement: Headings and ended blocks close root GFM tables

A line the CommonMark heading rules decide is part of a heading SHALL end the
table before it and belong to no table. When a table is ended by a line that
CommonMark decides is root paragraph text, no table SHALL start on that line
or on a following line that GFM keeps in the block it starts: for a list item,
until its list ends under CommonMark list item and laziness rules, again for
each list that a root paragraph item line starts where one ends; for an HTML
block, up to the next blank line.

#### Scenario: Rows after a list item that ended a table are not a new table

- **WHEN** a table is ended by `2. item`, which is followed without a blank line by another header row, delimiter row, and body row, and a range starts at that body row
- **THEN** no header pair is emitted

#### Scenario: A table after an ATX heading that ended a table has a header

- **WHEN** a table is ended by `# H`, which is followed by another header row, delimiter row, and body row, and a range starts at that body row
- **THEN** the second table's header pair is emitted before the window

#### Scenario: A table after the end of a list that ended a table has a header

- **WHEN** a table is ended by `2. item`, which is followed without a blank line by `# H` and then another header row, delimiter row, and body row, and a range starts at that body row
- **THEN** the second table's header pair is emitted before the window

#### Scenario: A table that GFM keeps in a list that ended a table gets no header

- **WHEN** a table is ended by `2. item`, which is followed by a blank line and then a header row, delimiter row, and body row each indented three spaces, and a range starts at that body row
- **THEN** no header pair is emitted, because GFM keeps those rows in the list item

#### Scenario: Rows after a list of another type that ends that list are not a new table

- **WHEN** a table is ended by `2. item`, which is followed by `3) sub` and then, without a blank line, another header row, delimiter row, and body row, and a range starts at that body row
- **THEN** no header pair is emitted, because GFM keeps those rows in the list that `3) sub` starts

#### Scenario: A setext heading over table lines takes precedence

- **WHEN** a table's last body row is followed by `===` within the read window, and a range starts at a body row
- **THEN** the table's lines are that setext heading's text, and no header pair is emitted

### Requirement: Ranged Markdown reads prepend their ancestor headings

An ordinary, non-`:raw`, non-`:outline` ranged `read` of a `text/markdown`
source SHALL prepend the direct root-heading ancestor chain of each passage's
first requested source line N, shallowest first. The preceding context line at
N-1 remains shown but does not select headings. Each ancestor SHALL be rendered
from its own source lines with the ordinary one-based `N:` prefix followed by a
space. An ATX heading contributes its heading line; a setext heading
contributes all of its text lines plus its underline, verbatim. The chain SHALL
NOT include an excerpt line and SHALL NOT apply the outline reader's 120-code-
unit cut. A heading line already shown by the context-expanded window or an
earlier chain SHALL NOT be repeated. A heading whose own lines include line N,
such as a setext heading whose text line or underline is requested, is N's own
heading and SHALL NOT be emitted as N's ancestor.

When line N is a body row of a root GFM table, as defined by the root GFM table
requirements, the read SHALL also emit that table's header row and delimiter
row, verbatim with the ordinary prefix, after the ancestor chain and before the
window; a line of the pair already shown by the window or an earlier passage
SHALL NOT be repeated. A range whose N is the header or delimiter row, or that
starts outside a table, SHALL emit no header pair.

A single-range result that emits at least one ancestor or header line SHALL use the plural
`requestedRanges` and `shownRanges` fields. Its `requestedRanges` SHALL contain
only the requested source interval, while its `shownRanges` SHALL contain the
ancestor and header lines and the ordinary context-expanded window, merging adjacent
intervals. A range with no emitted ancestor or header line SHALL retain the singular
result shape. Comma-separated reads SHALL apply this rule independently to every
merged passage using that passage's first requested line, deduplicate by source
line, and keep the content in source order: a chain emits only ancestor and header
lines before its passage's first shown line, and a chain line that would precede
content already emitted SHALL be skipped. A chain heading whose earlier lines
an earlier passage already emitted therefore contributes only its remaining
lines, which directly follow those emitted lines, so a setext heading's text
lines and underline are never separated by other output.

Ancestor and header lines SHALL count against the shared 2,000-line ceiling
and serialized result bound. A header pair is the innermost unit of its
passage's chain and is admitted or dropped as one unit. If a passage's
complete chain plus all mandatory output through
the first requested line N does not fit, including the N-1 context line when it
is shown and not already emitted and line N, whole units SHALL be dropped
from the outermost end until the innermost remaining unit plus that mandatory
output fits. A setext heading's text lines and underline SHALL be dropped as
one unit. If even the innermost unit does not fit, no chain SHALL be emitted
and the passage window SHALL still be returned when it can fit. `nextOffset`
keeps its existing meaning for single- and multi-range reads and never
identifies a line emitted only as an ancestor or header. A continuation at
`nextOffset + 1` SHALL calculate a fresh chain, so an ancestor MAY reappear
across continuations. A trimmed or absent chain SHALL be silent and SHALL NOT
add a flag field.

A ranged read SHALL never read past its requested window. The Markdown scanner
SHALL end at the window end; a line whose role is undecided at that boundary
SHALL count as not a heading for this read. An open paragraph that might become
a setext heading and an unclosed line-one `---` block SHALL be replayed as
Markdown rather than resolved with later input.

The rule SHALL apply uniformly to host paths, `file://`, `kb://`, `skill://`,
and web renders labeled `text/markdown`, after existing permission admission
and source resolution. It SHALL preserve each source's existing identity,
Knowledge attribution and untrusted-content notice, web provenance, and
execution-time coordinates. `:raw`, `:outline`, directory reads, unselected
reads, empty files, non-Markdown reads, and `edit`/`write` post-edit previews
SHALL remain unchanged.

#### Scenario: A ranged read prepends its enclosing headings

- **WHEN** a Markdown file has `# Level one` at line 13, `## Level two` at line 32, `### Level three` at line 54, and a read requests `VISION.md:60-72`
- **THEN** the result emits the following source lines in order, including the ordinary context lines at 59 and 73:

  ```text
  13: # Level one
  32: ## Level two
  54: ### Level three
  59: <context line>
  60: ... through 72: <requested lines>
  73: <context line>
  ```

- **AND** the result reports `requestedRanges: [{startLine: 60, endLine: 72}]` and `shownRanges` covering `{13,13}`, `{32,32}`, `{54,54}`, and `{59,73}`

#### Scenario: Setext ancestors retain all text lines and the underline

- **WHEN** the first requested line of a Markdown passage is enclosed by a setext heading whose text occupies lines 9 and 10 and whose underline occupies line 11
- **THEN** all three source lines are emitted verbatim before the passage
- **AND** the three adjacent ancestor lines appear as one `{startLine: 9, endLine: 11}` interval in `shownRanges`

#### Scenario: A requested line inside a setext heading is not its own ancestor

- **WHEN** the first requested line of a Markdown range is a text line of a setext heading that begins before the preceding context line
- **THEN** that heading's earlier text lines are not emitted as ancestors
- **AND** only the headings enclosing that setext heading are prepended

#### Scenario: An ancestor adjacent to the context line merges

- **WHEN** an ancestor heading is immediately before the preceding context line for a requested Markdown range
- **THEN** the heading, context line, requested lines, and following context line are emitted once in source order
- **AND** the adjacent heading and context line are represented in one merged `shownRanges` interval

#### Scenario: A window starting on a heading does not repeat it

- **WHEN** the requested line of a Markdown range is itself a heading already present in the selected window
- **THEN** the direct ancestor chain selected by that requested line is emitted before the window
- **AND** that heading source line appears only once

#### Scenario: No enclosing heading and no table keeps the singular shape

- **WHEN** an ordinary Markdown range starts in content that is before any root heading and outside any root GFM table, or starts at line 1
- **THEN** the read returns its existing context-expanded content
- **AND** it retains singular `requestedRange` and `shownRange` fields and emits no ancestor or header line

#### Scenario: A headingless table body row keeps the plural shape

- **WHEN** an ordinary Markdown range whose first requested line is a body row of a root GFM table, other than that table's first, starts before any root heading
- **THEN** the read emits that table's header row and delimiter row before the window
- **AND** it reports plural `requestedRanges` and `shownRanges` and emits no ancestor line

#### Scenario: An edit preview of a Markdown file has no ancestors

- **WHEN** `edit` or `write` produces a post-edit preview for a Markdown file whose changed region has an enclosing heading
- **THEN** the preview retains its existing context and line-range behavior without ancestor headings
- **AND** the mutation result does not promote its singular `shownRange`

#### Scenario: Non-Markdown `.txt` remains unchanged

- **WHEN** an ordinary range selects content from a `.txt` file with heading-looking lines
- **THEN** the result has the existing text-read content and context behavior
- **AND** it emits no ancestor headings and does not promote its range fields

#### Scenario: `:raw` remains unchanged

- **WHEN** the model reads a Markdown range with `:raw`
- **THEN** the selected source bytes remain verbatim without context or generated prefixes
- **AND** no ancestor line is emitted

#### Scenario: `:outline` remains unchanged

- **WHEN** the model reads a scoped Markdown range with `:outline`
- **THEN** the result follows the outline representation's existing scope, ancestor, excerpt, and output rules
- **AND** ordinary ranged-read ancestors are not added a second time

#### Scenario: A comma read with two passages emits a shared ancestor once

- **WHEN** a Markdown file has one root heading enclosing two disjoint requested passages in different child sections and the model requests both in one comma selector
- **THEN** each passage is preceded by its direct ancestor chain, in source order
- **AND** the shared root heading is emitted once, while each distinct child heading is emitted once before its own passage
- **AND** `requestedRanges` excludes all ancestor lines and `shownRanges` includes them

#### Scenario: A setext ancestor straddling an earlier passage continues it

- **WHEN** an earlier passage of a comma-separated Markdown read shows a setext heading's leading text lines but not its underline, and that heading encloses a later passage's first requested line
- **THEN** the later passage's chain emits only the heading's unshown remaining lines, directly after the earlier passage's last line
- **AND** no heading line is repeated or emitted out of source order

#### Scenario: A continuation at `nextOffset + 1` gets its own chain

- **WHEN** a truncated Markdown range returns a `nextOffset` inside a section and the caller retries from `nextOffset + 1`
- **THEN** the retry emits the direct ancestor chain for the retry's first requested line when it fits
- **AND** the retry does not treat the earlier result's chain as carried state

#### Scenario: Outermost headings are dropped first when a chain does not fit

- **WHEN** the chain is `# Title`, `## Setup`, and `### Linux`, and the shared budget fits only one heading line plus all mandatory output through the first requested line, including a shown and not already emitted N-1 context line and line N
- **THEN** the result emits `### Linux` and the requested passage, without `# Title` or `## Setup`
- **AND** whole setext headings are dropped as units, and if even the deepest heading cannot fit the passage window still returns when it can without emitting a chain

#### Scenario: Web Markdown renders get ancestors and web `text/plain` does not

- **WHEN** the web read renders one locator as `text/markdown` and another as `text/plain`, both with the same ordinary range selector
- **THEN** the Markdown result includes its ancestor headings and the plain-text result does not
- **AND** both results retain their existing web `path`, `finalUrl`, `method`, adapter, notes, and truncation behavior

#### Scenario: A `kb://` ranged read gets ancestors and keeps Space attribution and notice

- **WHEN** the model reads a Markdown note through `kb://<space-id>/notes/guide.md:60-72`
- **THEN** the result includes the direct ancestor chain and ordinary context lines for that note
- **AND** it retains the Space identifier, display name, locator, and untrusted-content notice

#### Scenario: A range inside a table prepends the header pair

- **WHEN** a Markdown file has `# Iterative Review Refinement` at line 6, `## Common Rationalizations` at line 124, a table header row at line 126 and its delimiter row at line 127, and a read requests lines 129 through 130
- **THEN** the result emits lines 6, 124, 126, 127, and 128 through 131, in that order
- **AND** `requestedRanges` is `[{startLine: 129, endLine: 130}]` and `shownRanges` covers `{6,6}`, `{124,124}`, and `{126,131}`

#### Scenario: A range at the first body row emits only the header row

- **WHEN** a read requests a Markdown range whose first line is a table's first body row, so the delimiter row is the ordinary preceding context line
- **THEN** only the header row is emitted before the window, directly followed by the delimiter row
- **AND** the header row and the window form one merged `shownRanges` interval

#### Scenario: A comma read starting twice in one table emits its pair once

- **WHEN** a comma read's two passages both start at body rows of the same table
- **THEN** the header pair is emitted once, before the first passage
- **AND** the second passage emits no header line

#### Scenario: The header pair outlasts outer headings under a tight budget

- **WHEN** a range starts at a table body row under `# Title` and `## Setup`, and the shared budget fits only the header pair plus all mandatory output through the first requested line
- **THEN** the result emits the header pair and the passage, without `# Title` or `## Setup`
- **AND** if the header pair does not fit either, no chain is emitted and the passage window still returns when it can

### Requirement: Image reads return an image result

A native `read` MUST return an image result when the bytes it acquires are a PNG, JPEG, GIF, or
WebP image. The source can be a host path, `file:` alias, or Workspace-relative path, `kb://`,
`skill://`, a web image body, or `media://`. The model-facing result MUST carry `status: "success"`, `kind: "image"`, the
original's `mediaType`, `width`, and `height`, and the source's existing attribution fields, and no
`content` or image bytes. The result MUST NOT depend on the Run's model.

#### Scenario: A host PNG returns an image result

- **WHEN** the model reads `/work/shot.png`, a regular file whose bytes are a 1600 by 900 PNG image
- **THEN** the result has `status: "success"`, `kind: "image"`, `mediaType` `image/png`, `width` 1600, `height` 900, and `path` `/work/shot.png`
- **AND** it carries no `media` field, no `content`, and no encoding of the image bytes
- **AND** its stored tool output carries `display.thumbnail`, which the model never receives

#### Scenario: A skill image keeps the skill envelope

- **WHEN** the model reads `skill://pdf/assets/sample.png`, whose bytes are a PNG image
- **THEN** the result is the image result with the logical locator, selected source, `resolvedPath`, and `skillDirectory`
- **AND** it carries no `content`

#### Scenario: A model without image input still receives the envelope

- **WHEN** a Run whose model declares no image input reads `/work/shot.png`, whose bytes are a PNG image
- **THEN** the tool result is the same image result that a Run on a model declaring image input receives
- **AND** the image is decoded all the same, and its stored tool output carries the same `display.thumbnail`

### Requirement: Only a media read's image result carries a media locator

Only a `media://` read's image result MUST carry `media`, the stored object's locator. Every other
image result MUST carry no `media` field and no `media://` locator. It MUST be stored in its tool
output with the display-only thumbnail that `media-attachments` defines, as `display.thumbnail`,
when one fits its cap. That thumbnail never reaches the model.

#### Scenario: An unstored image result carries a thumbnail and no locator

- **WHEN** the model reads `https://example.test/shot.png`, which serves a PNG image
- **THEN** the result carries no `media` field and no `media://` locator
- **AND** its stored tool output carries `display.thumbnail`, which no model request carries

### Requirement: Image detection reads leading bytes before text decoding

For a regular file on a host path, `file:` alias, Workspace-relative path, `kb://`, or `skill://`,
after the same admission, permission decision, owner resolution, and regular-file check as a text
read, the reader SHALL compare the file's leading bytes with the PNG, JPEG, GIF, and WebP signatures
and the PDF signature `%PDF-` before any UTF-8 decoding or line counting.

#### Scenario: The extension does not decide

- **WHEN** the model reads `/work/notes.png`, whose bytes are an HTML document, and `/work/diagram.dat`, whose bytes are a JPEG image
- **THEN** `/work/notes.png` returns its text with line numbers and no image is decoded
- **AND** `/work/diagram.dat` returns the image result with `mediaType` `image/jpeg`

#### Scenario: An SVG file stays text

- **WHEN** the model reads `/work/logo.svg`
- **THEN** the result is the file's text with line numbers, as an ordinary text read returns it
- **AND** no image is decoded

#### Scenario: A denied read decodes nothing

- **WHEN** permission admission denies a `read` of `/work/shot.png`, whose bytes are a PNG image
- **THEN** the tool returns `permission_denied` without opening the file
- **AND** no image is decoded and no `thumbnail` is produced

#### Scenario: The extension does not decide for a PDF

- **WHEN** the model reads `/docs/paper.bin`, whose leading bytes are `%PDF-` and which is a PDF, and `/docs/notes.pdf`, whose bytes are plain text
- **THEN** `/docs/paper.bin` returns the PDF result
- **AND** `/docs/notes.pdf` returns its text with line numbers and no PDF is parsed

#### Scenario: The extension never decides the path

- **WHEN** any such read encounters a file
- **THEN** the path is chosen only from the file's leading bytes, and the extension never decides
  whether the read takes the media path or the text path

#### Scenario: Bytes matching no signature stay on the text path

- **WHEN** the bytes of any such read match no accepted signature, an SVG document included
- **THEN** the read stays on the text path unchanged and decodes no image and parses no PDF

### Requirement: Image reads are decoded without being stored

The worker MUST decode an image from a source other than `media://` with the `media-store` image
preparation. The worker MUST NOT write it to the media store, for a model read and for a
prompt-import read. The stored part MUST keep its model variant as the retained bytes that
`media-attachments` defines. Each such read MUST decode its bytes again and MUST reuse no image or
identifier from an earlier read.

#### Scenario: A read image creates no media object

- **WHEN** the model reads `/work/shot.png`, whose bytes are a PNG image
- **THEN** the Run owner holds no media object for those bytes
- **AND** the result names the image only by its `path`

#### Scenario: A prompt-import read is not stored either

- **WHEN** a prompt import reads `/work/shot.png` through `read` with system origin `prompt-import`
- **THEN** the result is the same image result that a model `read` returns
- **AND** no media object is created

#### Scenario: Re-reading an image decodes it again

- **WHEN** the model reads `/work/shot.png` in one turn and again in a later turn
- **THEN** the later read decodes the file again and returns an image result with no `media` field
- **AND** the later read's image is attachable in the later turn's Run
- **AND** the earlier read keeps its own retained bytes

### Requirement: Image decode refusals fail the read

A regular file whose leading bytes match an accepted image signature or the PDF signature and whose
size exceeds the media store's byte bound SHALL be refused without being read whole. A file matching
no signature SHALL stay on the text path whatever its size. A decode refusal SHALL fail the read with
a bounded structured error, store nothing, and not fall back to text.

#### Scenario: An oversized image is refused

- **WHEN** the model reads a 21 MiB PNG file, or a PNG file under 20 MiB whose header declares 41 megapixels
- **THEN** the read fails with `media_too_large` and the message `Image exceeds 20 MiB or 40 megapixels`
- **AND** no image is decoded, nothing is stored, and no text content is returned

#### Scenario: An oversized PDF is refused

- **WHEN** the model reads a 21 MiB file whose leading bytes are `%PDF-`, or a PDF file under 20 MiB with 101 pages
- **THEN** the read fails with `media_too_large` and the message `PDF exceeds 20 MiB or 100 pages`
- **AND** the 21 MiB file is not read whole, nothing is stored, and no text content is returned

#### Scenario: An encrypted or unopenable PDF is refused

- **WHEN** the model reads an encrypted PDF file, or a file whose leading bytes are `%PDF-` followed by bytes that do not open as a PDF
- **THEN** the read fails with `unsupported_media_type`
- **AND** nothing is stored and no text content is returned

#### Scenario: A large text file is read as text

- **WHEN** the model reads `/work/app.log`, a 25 MiB regular file whose bytes are text
- **THEN** the read returns the file's text with line numbers under the ordinary text read rules
- **AND** it does not fail with `media_too_large`, no image is decoded, and no PDF is parsed

#### Scenario: A decode refusal's error names what was detected

- **WHEN** any such read is refused, because an image is over the byte or pixel bound, a PDF is over
  the byte or page bound, bytes matching a signature cannot be decoded, or a PDF is encrypted or
  does not open
- **THEN** an image over the byte or pixel bound fails with `media_too_large` and the message
  `Image exceeds 20 MiB or 40 megapixels`
- **AND** a PDF over the byte or page bound fails with `media_too_large` and the message
  `PDF exceeds 20 MiB or 100 pages`
- **AND** bytes that match a signature but cannot be decoded, and a PDF that is encrypted or does
  not open, fail with `unsupported_media_type`

### Requirement: Media locators read the owner's stored media

`read` SHALL accept `media://<id>`, where `<id>` is a lower-case canonical UUID under the
`media-store` locator grammar, and SHALL return, for the Run owner's object with that id, the image
result for an image or the PDF result for a PDF, with `media` and `path` both equal to the locator.
The id SHALL resolve under tenant enforcement against the Run owner only, and another owner's id and
an unknown id SHALL return the same `not_found`.

#### Scenario: The owner's stored image is returned

- **WHEN** the model reads `media://<id>` naming an image the Run owner stored
- **THEN** the result is the image result with `media` and `path` equal to `media://<id>` and the stored original's `mediaType`, `width`, and `height`
- **AND** no media object is created or changed, and the stored tool output carries no `thumbnail`

#### Scenario: The owner's stored PDF is returned

- **WHEN** the model reads `media://<id>` naming a PDF the Run owner stored
- **THEN** the result is the PDF result with `media` and `path` equal to `media://<id>` and the stored object's `mediaType` `application/pdf`, `pages`, and `byteSize`
- **AND** no media object is created or changed, and the result carries no `content` and no `thumbnail`

#### Scenario: Another owner's id is indistinguishable from an unknown id

- **WHEN** the model reads `media://<id>` naming an object another owner stored, and separately a well-formed id with no stored object
- **THEN** both reads return the same `not_found` result
- **AND** neither result carries any field of the other owner's object

#### Scenario: Bare and malformed media locators are invalid

- **WHEN** the model reads `media://`, `media://123`, or `media://` followed by an upper-case UUID
- **THEN** the tool returns `invalid_path`
- **AND** no media lookup is performed

#### Scenario: Any invalid media locator fails before lookup

- **WHEN** any read's `media://` locator is bare or carries a malformed `id`, an upper-case UUID
  included
- **THEN** the tool returns `invalid_path`
- **AND** no media lookup is performed

### Requirement: Media locators route before local path resolution

`media://` SHALL be a scheme the shared locator parser recognizes, routed before local path
resolution like `kb://`, `skill://`, and web locators, so it is never projected from an entered
Workspace root, and `read` SHALL accept it on a process without a native executor.

#### Scenario: A media locator is read without host authority

- **WHEN** a process with no `tools.nativeExecutorId` allowlists `read`, and the model calls `read` with `media://<id>` naming an image the Run owner stored
- **THEN** the read returns that image result without returning `executor_unavailable`
- **AND** it binds no native executor identity and is not projected from an entered Workspace root

### Requirement: Media locators are read-only and take no selector

A `media://` read SHALL store nothing, SHALL NOT change the stored object, SHALL neither require
nor bind a native executor identity, and SHALL trigger no instruction-file chain. Any selector on a
`media://` locator SHALL fail with `invalid_selector` before any lookup. `edit` and `write` SHALL
reject a `media://` locator with the unsupported-operation error, without a lookup or any effect.

#### Scenario: A media read takes no selector

- **WHEN** the model reads `media://<id>:raw`, `media://<id>:1-5`, or `media://<id>:outline`
- **THEN** the tool returns `invalid_selector`
- **AND** no media lookup is performed

#### Scenario: Media locators are read-only

- **WHEN** `edit` or `write` targets `media://<id>`
- **THEN** the tool returns the unsupported-operation error
- **AND** the stored object is unchanged and no file is created

#### Scenario: A media read loads no instruction files

- **WHEN** the model reads `media://<id>` while a Workspace is entered
- **THEN** the result is the image result
- **AND** no instruction-file chain is triggered by the read

### Requirement: PDF reads return a PDF result

A native `read` SHALL return a PDF result when the bytes it acquires are a PDF: a host path, `file:` alias, or Workspace-relative path, `kb://`, `skill://`, a web PDF body, or `media://`. The model-facing result SHALL carry `status: "success"`, `kind: "pdf"`, `mediaType: "application/pdf"`, `pages`, `byteSize`, and the source's existing attribution fields, and no `content`, range fields, or PDF bytes. It SHALL NOT depend on the Run's model and SHALL carry no `thumbnail`.

#### Scenario: A host PDF returns a PDF result

- **WHEN** the model reads `/docs/paper.pdf`, a regular file whose bytes are a 15-page PDF of 2,215,244 bytes
- **THEN** the result has `status: "success"`, `kind: "pdf"`, `mediaType` `application/pdf`, `pages` 15, `byteSize` 2215244, and `path` `/docs/paper.pdf`
- **AND** it carries no `media` field, no `content`, no range fields, and no encoding of the PDF bytes
- **AND** its stored tool output carries no `thumbnail`

#### Scenario: A skill PDF keeps the skill envelope

- **WHEN** the model reads `skill://pdf/assets/sample.pdf`, whose bytes are a PDF
- **THEN** the result is the PDF result with the logical locator, selected source, `resolvedPath`, and `skillDirectory`
- **AND** it carries no `content`

#### Scenario: A model without PDF input still receives the envelope

- **WHEN** a Run whose model declares no `pdf` input reads `/docs/paper.pdf`, whose bytes are a PDF
- **THEN** the tool result is the same PDF result that a Run on a model declaring `pdf` input receives
- **AND** the PDF is parsed all the same

### Requirement: Only a media read's PDF result carries a media locator

Only a `media://` read's PDF result SHALL carry `media`, the stored object's locator. Every other PDF result SHALL carry no `media` field and no `media://` locator.

#### Scenario: An unstored PDF result carries no locator

- **WHEN** the model reads `https://example.test/paper.pdf`, which serves `application/pdf` with a body that starts `%PDF-`, and separately reads `/docs/paper.pdf`, whose bytes are a PDF
- **THEN** neither result carries a `media` field or a `media://` locator
- **AND** each names the PDF only by its `path`

#### Scenario: A media read's PDF result carries its locator

- **WHEN** the model reads `media://<id>` naming a PDF the Run owner stored
- **THEN** the result carries `media` equal to `media://<id>`

### Requirement: PDF reads are parsed without being stored

The worker MUST parse a PDF from a source other than `media://` with the preparation that
`media-store` applies to an uploaded PDF. The worker MUST NOT write it to the media store, for a
model read and for a prompt-import read. The stored part MUST keep its original as the retained
bytes that `media-attachments` defines. Each such read MUST parse its bytes again and MUST reuse no
PDF or identifier from an earlier read.

#### Scenario: A read PDF creates no media object

- **WHEN** the model reads `/docs/paper.pdf`, whose bytes are a PDF
- **THEN** the Run owner holds no media object for those bytes
- **AND** the result names the PDF only by its `path`

#### Scenario: A prompt-import PDF read is not stored either

- **WHEN** a prompt import reads `/docs/paper.pdf` through `read` with system origin `prompt-import`
- **THEN** the result is the same PDF result that a model `read` returns
- **AND** no media object is created

#### Scenario: Re-reading a PDF parses it again

- **WHEN** the model reads `/docs/paper.pdf` in one turn and again in a later turn
- **THEN** the later read parses the file again and returns a PDF result with no `media` field
- **AND** the later read's PDF is attachable in the later turn's Run
- **AND** the earlier read keeps its own retained bytes

### Requirement: A selector on a PDF is refused

A read whose source is a PDF SHALL take no selector: any selector, every range member, `:raw`, and `:outline` included, SHALL fail with `invalid_selector` and the message `An image or PDF is read without a selector.`, the same message an image or `media://` selector refusal carries, and SHALL return no PDF result. On a regular file the PDF check on the leading bytes SHALL run before the line count an `N-` or `-K` member requires.

#### Scenario: A selector on a local PDF is refused

- **WHEN** the model reads `/docs/paper.pdf:1-10`, `/docs/paper.pdf:raw`, or `kb://<id>/papers/paper.pdf:raw`, and each file's leading bytes are `%PDF-`
- **THEN** the tool returns `invalid_selector` with the message `An image or PDF is read without a selector.`
- **AND** no line content and no PDF result is returned

#### Scenario: A tail member on a PDF is refused before counting

- **WHEN** the model reads `/docs/paper.pdf:-5`, whose leading bytes are `%PDF-`
- **THEN** the tool returns `invalid_selector` with the message `An image or PDF is read without a selector.`
- **AND** no line of the file is counted

#### Scenario: A selector on a web PDF is refused

- **WHEN** the model reads `https://example.test/paper.pdf:raw` or `https://example.test/paper.pdf:1-5` and the locator serves `application/pdf` with a body that starts `%PDF-`
- **THEN** the read fails with `invalid_selector` with the message `An image or PDF is read without a selector.`
- **AND** the raw bytes are not returned and no PDF result is returned

#### Scenario: A selector on a media locator is refused before lookup

- **WHEN** the model reads `media://<id>:raw` naming a PDF the Run owner stored
- **THEN** the tool returns `invalid_selector` with the message `An image or PDF is read without a selector.`
- **AND** no media lookup is performed

### Requirement: Read reject clauses filter web search output but never govern the search

The statement that `read` `path` clauses do not restrict `web_search` MUST mean that they never admit or refuse a `web_search` call. In the `default` mode, each `read` reject clause MUST remove the `web_search` results and citations that it matches, as `web-search` defines. An absent `read` allow MUST NOT remove a `web_search` result.

#### Scenario: A read reject removes a search result

- **WHEN** the `read` group rejects `^https://grokipedia\.com/` and allows `^https://`, and an engine returns a `grokipedia.com` result
- **THEN** the `web_search` call succeeds and its output does not contain that result
- **AND** a `read` of that URL is still rejected as `explicit_reject`

### Requirement: A write result carries no content

A successful `write` MUST store the mutated locator, the `created` or `replaced` marker, and the
written file's line count as `lineCount`. It MUST NOT store the written content or a diff. The owner
UI MUST render the written content from the call's `content` argument.

#### Scenario: A stored write is status only

- **WHEN** the model writes a 216-line file
- **THEN** the stored result carries `created: true` and `lineCount: 216`
- **AND** it carries no `content` and no `diff` key

### Requirement: A text read carries the source line count when it is known

A successful text read MUST carry the source's line count as `lineCount` when the count is
known. It is known for a web render, and for a regular file, `kb://` file, or `skill://` file of
at most 32 MiB, counted by a byte scan for line feeds without a decode. A larger file, and an
outline, MUST carry no `lineCount`. A directory listing MUST carry its requested-level entry count
as `entryCount`. A Machine read MUST carry the count the daemon reports and MUST omit it when the
daemon sends none.

#### Scenario: A ranged read reports the total

- **WHEN** the model reads `src/app.ts:12-40` of a 216-line file
- **THEN** the result carries `lineCount: 216`

#### Scenario: A large file carries no total

- **WHEN** the model reads `big.log:1-10` of a 2 GiB file
- **THEN** the result carries no `lineCount`
- **AND** the read does not scan the whole file

#### Scenario: Invalid bytes after the window do not fail the read

- **WHEN** the model reads `data.txt:1-10` of a 1 MiB file whose last line holds invalid UTF-8
- **THEN** the read succeeds with `lineCount` from the byte scan

#### Scenario: An outline carries no total

- **WHEN** the model reads `README.md:outline`
- **THEN** the result carries no `lineCount`

#### Scenario: An old daemon sends no count

- **WHEN** a Machine daemon that predates this field answers an `fs.read`
- **THEN** the hub result carries no `lineCount`
- **AND** the read succeeds with its other fields unchanged

### Requirement: A listing page that cannot advance fails closed

Notwithstanding the ordinary truncation rule, when the header and the first entry of the requested
window leave no room in the result cap and the flat level serves no page, the read MUST fail with
`representation_too_large` and MUST carry no listing and no continuation. The same MUST hold when
the requested window keeps no entry, the header alone exceeds the cap, and the flat level serves no
page.

#### Scenario: A listing too wide for its first entry fails closed

- **WHEN** the header and the first entry of the requested window exceed the result cap and the
  flat level serves no page
- **THEN** the read fails with `representation_too_large`
- **AND** it carries no listing and no continuation

#### Scenario: A header over the bound with no entry fails closed

- **WHEN** the requested window keeps no entry, its header alone exceeds the result bound, and the
  flat level serves no page
- **THEN** the read fails with `representation_too_large`
- **AND** it carries no listing and no continuation

### Requirement: A tree page that cannot hold its first entry keeps the level

Notwithstanding the ordinary truncation rule, a tree page whose first entry and its elision
marker do not fit MUST keep the header and name the flat continuation when the flat read serves a
page. When the header-only page exceeds the cap, the read MUST return the flat page of the
requested level instead. The flat page MUST carry no elision marker, and MUST carry a continuation only when the cap cuts it. A
flat level that serves no page MUST fail as the fail-closed rule states.

#### Scenario: A first entry that does not fit keeps the header

- **WHEN** the first requested-level entry and its elision marker do not fit the cap, the header
  alone fits with its continuation, and the flat read serves a page
- **THEN** the content is the header alone, with `truncated: true` and `nextOffset: 0`
- **AND** the continuation names the flat read

#### Scenario: A header page that does not fit returns the flat level

- **WHEN** the flat level fits the cap and the header alone with its continuation does not
- **THEN** the content is the flat page of the requested level, with no elision marker
- **AND** the result is not truncated and carries no continuation

### Requirement: An unselected read requests the whole source

A text file read with no line selector MUST report `requestedRange` from its first line to its
`lineCount`. This applies when the count is known and not zero. Thus a read that the bound cuts resumes to the end
of the source. When the count is unknown, `requestedRange` MUST end at line 2000, the read line
ceiling. An empty file and a directory listing MUST report no `requestedRange`. The continuation of
a listing stays open.

#### Scenario: An unselected read of a counted file requests every line

- **WHEN** the model reads `notes.txt` of a 3,000-line file and the bound cuts it at line 1500
- **THEN** the result carries `requestedRange` 1..3000 and `nextOffset: 1500`

#### Scenario: An empty file requests no range

- **WHEN** the model reads an empty `notes.txt`
- **THEN** the result carries `lineCount` 0
- **AND** it carries no `requestedRange`

#### Scenario: A listing reports no range

- **WHEN** the model lists a directory of 120 entries and the bound stops the page at entry 50
- **THEN** the result carries no `requestedRange`
- **AND** its continuation is open (`:L51-`)

### Requirement: Project locators use the native read interface

Native `read` MUST accept `projects://` resources under the `project-discovery` capability. It MUST route them before local path or Workspace projection. Scheme acceptance MUST reach prompt imports through the existing native acceptance interface. Project reads MUST require no native executor and MUST NOT bind one.

#### Scenario: A Project read works without native execution

- **WHEN** an installation offers `read` without a native executor and the Run reads an admitted Project locator
- **THEN** the read returns the owner's Project data without `executor_unavailable`
- **AND** no executor binding changes

#### Scenario: A Workspace does not change Project authority

- **WHEN** a bound Chat reads `projects://`
- **THEN** the read uses the owner's Project datastore
- **AND** it does not read a file relative to the Workspace

### Requirement: Line members can name the L unit

A line member MUST accept the unit letter `L`, in upper or lower case, before its first number.
Thus `L5`, `L5-10`, `L5+10`, `L5-`, and `-L5` MUST select the same lines as `5`, `5-10`, `5+10`,
`5-`, and `-5`. When the first number of a range carries the letter, the second number can also
carry it, as in `L5-L10`. The letter MUST NOT appear in any other position. A member without a
letter MUST mean lines.

#### Scenario: Every line spelling reads the same lines

- **WHEN** the model reads `notes.md:L5-10`, `notes.md:5-10`, `notes.md:l5-L10`, and `notes.md:L5+6` of one file
- **THEN** each read returns lines 5 through 10 with the same context lines and range metadata

#### Scenario: The other forms take the letter

- **WHEN** the model reads `:L5-`, `:-L5`, `:raw:L4-5`, `:L4-5:raw`, and `:outline:L5-40` of a Markdown file
- **THEN** each read equals the read of the same form without the letter

#### Scenario: Every text source accepts the letter

- **WHEN** the model reads `kb://<id>/a.md:L5-10`, `ssh://box/etc/os-release:L2-3`, `https://example.test/guide:L10-20`, `artifact://grep-1:L5-7`, and `job://bash-4/stdout:-L50`
- **THEN** each read selects the same lines as the same form without the letter

#### Scenario: A literal file name wins over the letter

- **WHEN** a host file named `/tmp/notes:L5` exists and the model reads `/tmp/notes:L5`
- **THEN** the read returns that file, not line 5 of `/tmp/notes`

#### Scenario: A letter in another position is outside the grammar

- **WHEN** the model reads `kb://<id>/notes.md:L5+L10` or `kb://<id>/notes.md:5-L10`
- **THEN** the tool returns `invalid_selector` with the shared refusal message

### Requirement: A selector list names one unit

Each member of a comma list MUST carry its own unit letter or no letter. A bare member and an `L`
member both name lines, so one list MUST accept both. A list that names two units MUST fail with
`invalid_selector`. No source accepts a second unit yet, so a reserved letter in any member MUST
fail the list.

#### Scenario: Bare and lettered members combine

- **WHEN** the model reads `notes.md:L5-16,L960-973` and `notes.md:5-16,L960-973` of one file
- **THEN** both reads return the same ranges with the same metadata

#### Scenario: A second unit fails the list

- **WHEN** the model reads `notes.md:L5,P2`
- **THEN** the tool returns `invalid_selector` and reads no line

### Requirement: A misplaced unit letter is refused with a fixed hint

A member that puts `L` before its minus sign, such as `L-5`, MUST fail with `invalid_selector` on
every source, after any literal-path probe. The message MUST be
`Write -L5 for the last 5 lines, or L1-5 for the first 5.`, with the number of the member in place
of `5`. This refusal MUST NOT add the `%3A` spelling.

#### Scenario: The hint names both readings

- **WHEN** the model reads `/tmp/notes.md:L-20` and no file has that literal name
- **THEN** the tool returns `invalid_selector` with the message `Write -L20 for the last 20 lines, or L1-20 for the first 20.`
- **AND** it reads no line

#### Scenario: The hint applies on a remote path

- **WHEN** the model reads `ssh://box/notes:L-5` or `kb://<id>/notes.md:L-5`
- **THEN** the tool returns `invalid_selector` with the hint and no other text
- **AND** the read opens no file named `notes:L-5`

### Requirement: Unit letters are reserved

The grammar MUST reserve `L` for lines, `P` for pages, and `M` for messages, in either case. Only a Chat message index accepts `M`, under conversation-reads. No source accepts `P`.

Every non-Chat source MUST refuse an `M` or `P` member with `invalid_selector` after any literal-path probe. Remote SSH and Machine reads MUST also refuse those reserved units. An unknown letter MUST stay outside the grammar.

#### Scenario: A reserved unit fails on a text file

- **WHEN** the model reads `/tmp/notes.md:P3` or `/tmp/notes.md:-M2` and no file has that literal name
- **THEN** the tool returns `invalid_selector` with the shared refusal message

#### Scenario: A reserved unit is a selector on a remote path

- **WHEN** the model reads `ssh://box/notes:M2`
- **THEN** the tool returns `invalid_selector` and opens no file named `notes:M2`
- **AND** `ssh://box/notes%3AM2` reads the file named `notes:M2`

#### Scenario: A letter outside the reserved set stays on the path

- **WHEN** the model reads `ssh://box/notes:X5`
- **THEN** the read opens the file named `notes:X5`, because `X5` is not a selector shape there

#### Scenario: A literal file name wins over a reserved unit

- **WHEN** a host file named `/tmp/notes:P3` exists and the model reads `/tmp/notes:P3`
- **THEN** the read returns that file

### Requirement: A media source refuses a lettered member

An image, a PDF, and a `media://` locator take no selector. A line member with the letter `L` MUST
fail on them with `invalid_selector` and the message `An image or PDF is read without a selector.`,
as a bare member does. The tool MUST then decode no image or PDF.

#### Scenario: A lettered member on an image is refused

- **WHEN** the model reads `/work/shot.png:L1-10` or `media://<id>:L1`, and the source is an image
- **THEN** the tool returns `invalid_selector` with the message `An image or PDF is read without a selector.`
- **AND** no image is decoded

### Requirement: The shared selector refusal names the lettered forms

Each source that refuses a suffix outside the grammar MUST give this `invalid_selector` message. On a
source with a `%3A` spelling, that spelling MUST follow the message.

```text
A line selector is :L5, :L5-10, :L5+10, :L5-, or :-L5, or a comma-separated list of them. A bare number also reads as a line. :raw is the whole file, or :raw: followed by a list of them, and :outline takes one of them after the colon. A line number starts at 1.
```

#### Scenario: A malformed suffix gets the shared message

- **WHEN** the model reads `kb://<id>/notes.md:5-10x`
- **THEN** the tool returns `invalid_selector` with the shared refusal message, then the `%3A` spelling

### Requirement: Other line refusals name the lettered forms

The listing refusals of `artifact://`, `job://`, and the skill catalog MUST name their single forms
as `:L5-10`, `:L5+10`, `:L5-`, and `:-L5`. The web refusal that reports the rendered line count
MUST name the `L` forms and the range `L1-<n>`. Each of these messages MUST then say that a bare
number also reads as a line.

#### Scenario: A listing refusal names the lettered forms

- **WHEN** the model reads `artifact://:raw`
- **THEN** the refusal names the single forms `:L5-10`, `:L5+10`, `:L5-`, and `:-L5`
- **AND** it says that a bare number also reads as a line

#### Scenario: The web line-count refusal names the lettered forms

- **WHEN** the model reads `https://example.test/guide:L100-200` and the render is 3 lines long
- **THEN** the tool returns `invalid_selector` that names the `L` forms and the rendered range `L1-3`

### Requirement: Stead writes every selector in the canonical spelling

Each selector that Stead prints, stores in a new result, or writes as a read argument MUST use the
canonical spelling. A line member MUST carry an upper-case `L`, as in `L5`, `L5-10`, `L5+10`,
`L5-`, and `-L5`. Each list member MUST carry its letter, as in `L5-16,L960-973`. A raw range MUST
be `raw:L4-5`, and an outline scope MUST be `outline:L5-40`. Stead MUST NOT rewrite text that the
owner wrote. A message that quotes a selector from the model MUST quote it as written.

#### Scenario: A read argument that Stead writes is canonical

- **WHEN** Stead reads the first page of a Knowledge instruction file
- **THEN** the read argument ends in `:raw:L1-2000`

#### Scenario: A stored bare range stays valid

- **WHEN** a stored grep passage carries the locator `notes.md:5-10` and the model reads that locator
- **THEN** the read returns lines 5 through 10
- **AND** the stored locator is not rewritten, and its replay renders the file line `notes.md`

### Requirement: A line and column suffix reads the line

A suffix `:N:M` of two bare whole numbers MUST read line `N` of the locator before it, on every text
source. The tool MUST ignore the column `M`. A literal-path probe MUST run first where one exists.
Thus a file named `x:12:5` that exists is read as that file. The rule MUST NOT apply when either
part carries a letter or a range.

#### Scenario: A compiler location reads its line

- **WHEN** the model reads `src/x.ts:12:5` and no file named `src/x.ts:12:5` exists
- **THEN** the read returns line 12 of `src/x.ts` with context lines 11 and 13
- **AND** the read header names the shown range as `src/x.ts:L11-13`

#### Scenario: A literal file name wins over the line and column

- **WHEN** a host file named `/tmp/x:12:5` exists and the model reads `/tmp/x:12:5`
- **THEN** the read returns that file

#### Scenario: A letter names the line of a file with a colon

- **WHEN** a host file named `/tmp/x.ts:12` exists and the model reads `/tmp/x.ts:12:L5`
- **THEN** the read returns line 5 of `/tmp/x.ts:12`

#### Scenario: Every text source reads the line

- **WHEN** the model reads `kb://<id>/notes/a.md:12:5`, `ssh://box/etc/os-release:2:1`, or `https://example.test/src/x.ts:12:5`
- **THEN** each read returns line 12, line 2, or line 12 of the locator before the line and column

#### Scenario: A zero line is refused

- **WHEN** the model reads `/tmp/x.ts:0:5` and no file has that literal name
- **THEN** the tool returns `invalid_selector`

### Requirement: A line and column does not combine with a representation

A raw or outline member MUST NOT take a line-and-column suffix. The tool MUST refuse a suffix
`:raw:N:M` or `:outline:N:M` with `invalid_selector` on every source, after any literal-path probe. A final `:raw` after
`:N:M` MUST keep the shipped raw split. Thus `x.ts:12:5:raw` is line 5 of `x.ts:12`, read raw.
`2024:10:raw` MUST stay line 10 of `2024`, read raw.

#### Scenario: A raw suffix keeps its meaning

- **WHEN** the model reads `/tmp/2024:10:raw`
- **THEN** the read returns line 10 of `/tmp/2024`, read raw

#### Scenario: A representation with a line and column is refused

- **WHEN** the model reads `/tmp/x.ts:raw:12:5` or `kb://<id>/x.md:outline:12:5`, and no file has that literal name
- **THEN** the tool returns `invalid_selector`

#### Scenario: A final raw keeps the raw split

- **WHEN** a host file named `/tmp/x.ts:12` exists and the model reads `/tmp/x.ts:12:5:raw`
- **THEN** the read returns line 5 of `/tmp/x.ts:12`, read raw

### Requirement: GitHub blob line anchors select lines

A line anchor is a fragment `#L<n>` or `#L<n>-L<m>`, with upper-case `L`. An enabled GitHub
adapter can match a blob locator with a line anchor. The anchor MUST then select those lines of the
blob that the adapter renders. It MUST give the context, metadata, and header of `:L<n>` or `:L<n>-<m>`.
A `C<c>` column after a line number MUST be ignored. The fragment MUST NOT reach GitHub.

#### Scenario: A pasted GitHub range reads its lines

- **WHEN** the model reads `https://github.com/o/r/blob/main/f.ts#L10-L20` and an enabled GitHub adapter matches it
- **THEN** the read returns lines 10 through 20 of `f.ts` with the context lines of a `:L10-20` read
- **AND** the read header is `https://github.com/o/r/blob/main/f.ts:L9-21` with the source total
- **AND** no request to GitHub carries the fragment

#### Scenario: One line and columns

- **WHEN** the model reads the same blob with `#L10` or with `#L10C5-L20C3`
- **THEN** the read selects line 10, or lines 10 through 20

#### Scenario: A query keeps the anchor and loses the continuation

- **WHEN** the model reads `https://github.com/o/r/blob/main/README.md?plain=1#L10-L2500` and the render is cut
- **THEN** the read selects from line 10 and the header names the shown range
- **AND** the continuation states the remainder alone, because a locator with a query takes no line selector

### Requirement: A line anchor outside its rule keeps the shipped fragment rule

The read MUST drop a fragment that is not a line anchor, such as `#readme` or `#l10`, as every web
fragment is. The read MUST also drop an anchor when no enabled GitHub adapter matches the locator as
a blob. It MUST also drop it when that adapter fails and another method renders the read. An
anchor that an adapter matches MUST fail with `invalid_selector` before any request when it ends
before its start, or names line 0.

#### Scenario: Another fragment keeps its meaning

- **WHEN** the model reads `https://github.com/o/r/blob/main/README.md#readme` or `...#l10`
- **THEN** the read returns the whole file, as a read without the fragment does

#### Scenario: An anchor on another method is dropped

- **WHEN** the GitHub adapter fails for `https://github.com/o/r/blob/main/f.ts#L10-L20` and the read falls through to the generic ladder
- **THEN** the read returns the generic render without a line selection, with the note of the adapter

#### Scenario: A reversed anchor is refused

- **WHEN** an enabled GitHub adapter matches `https://github.com/o/r/blob/main/f.ts#L20-L10` or `...#L0`
- **THEN** the tool returns `invalid_selector` before any request
- **AND** without an enabled GitHub adapter, the same locator drops its fragment and reads the whole page

### Requirement: A line anchor and a selector together are refused

An enabled GitHub adapter can match a blob locator that carries a line anchor and also a selector,
`:raw` included. The read MUST then fail with `invalid_selector` before any request. This check
MUST run also for `:raw`, which skips the adapter for the read itself. The message MUST be
`This locator selects lines twice, with #<anchor> and with :<selector>. Write one of them.`, with
the anchor and the selector as written.

#### Scenario: A suffix and an anchor are refused

- **WHEN** the model reads `https://github.com/o/r/blob/main/f.ts:5-9#L10-L20` and an enabled GitHub adapter matches it
- **THEN** the tool returns `invalid_selector` with the message `This locator selects lines twice, with #L10-L20 and with :5-9. Write one of them.`
- **AND** no request is sent

#### Scenario: A raw read with an anchor is refused

- **WHEN** the model reads `https://github.com/o/r/blob/main/f.ts:raw#L10` and an enabled GitHub adapter matches the locator
- **THEN** the tool returns `invalid_selector` before any request

#### Scenario: Without the adapter the suffix wins

- **WHEN** `tools.webAdapters` disables the GitHub adapter and the model reads `https://github.com/o/r/blob/main/f.ts:5-9#L10-L20`
- **THEN** the read applies `:5-9` to the generic render and drops the fragment

### Requirement: Chat locators route to the owner datastore before Machine resolution

Native `read` MUST accept `chat://`, `chat://<uuid>`, and `chat://<uuid>/<seq>` under conversation-reads. Chat routing MUST precede Workspace projection and need no Machine. The reader MUST accept the resource-specific selectors of that capability. It MUST reject extra address components before datastore access. Chat scheme registration MUST NOT enable prompt imports. Mutations MUST follow the structured refusal of conversation-reads.

#### Scenario: Chat reads need no Machine

- **WHEN** an admitted Chat read runs without a reachable current Machine
- **THEN** it reads the owner datastore without binding or contacting a Machine

#### Scenario: Workspace does not alter Chat authority

- **WHEN** a bound Chat reads `chat://`
- **THEN** the result uses the trusted owner datastore, not a Workspace path
