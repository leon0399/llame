---
summary: "tools.permissions: groups, clause matching, decision order, and the recommended portable policy"
read_when:
  - you are configuring, restricting, or rolling back Stead tool-call permissions
  - you need to know why a call was rejected by a clause, or how to allowlist one domain
behavior:
  - ../reference/tools/bash.md
  - ../reference/tools/read.md
  - ../reference/tools/edit.md
  - ../reference/tools/write.md
  - ../reference/tools/enter-workspace.md
  - ../reference/locators/web.md
  - ../reference/locators/projects.md
  - ../reference/context-documents.md
  - ../reference/locators/chat.md
---

# Tool-call permissions

`tools.permissions` decides, per submitted call, whether an offered tool may
execute. Stead offers every tool unless the operator fully denies it or its
prerequisite is not configured. A group whose value is `false`, or whose
`reject` is `true`, fully denies the tool: it is not offered and is
uncallable in every permission mode, including `bypass`. Other rules decide
each call and never hide a tool. This document is the operator reference for the shipped
`tool-call-permissions` behavior.

## Configuration

Add permission groups under `tools.permissions`, keyed by an exact tool id. A
group is matched only when its key equals the executing tool's canonical id;
an unknown or no-longer-configured key (for example one left behind after a
tool is removed) is accepted at startup and simply never matches. A key that
starts with `mcp__` must be a valid MCP tool id or an `mcp__<server>__*`
namespace, or startup fails. Such a key also offers that tool or namespace,
which is how you opt in a Workspace-declared MCP server. Keys are not
wildcards: an `mcp__<server>__*` key offers its namespace and matches no call.

```json
{
  "tools": {
    "permissions": {
      "bash": {
        "allow": true,
        "reject": [{ "field": "command", "literal": "git push" }]
      },
      "read": {
        "allow": [{ "field": "path", "regex": "^kb://SPACE/notes/" }]
      },
      "write": {
        "allow": [{ "field": "path", "regex": "^kb://SPACE/notes/" }],
        "reject": [{ "allFields": true, "literal": "PRIVATE_MARKER" }]
      },
      "mcp__docs__fetch": { "allow": true },
      "web_search": false
    }
  }
}
```

Each group has optional `allow` and `reject`. Each is `true` (whole-tool) or an
array of clauses. A clause contains exactly one matcher (`literal` or `regex`)
and exactly one target (`field`, a top-level string argument property, or
`allFields: true`). `allFields` is valid only under `reject`. An empty array or
an omitted matcher matches nothing; `false` is invalid inside a group. A whole
group may be `false`, which fully denies the tool and keeps no group.

## Decision order

1. If the tool has no group, the call is rejected (`no_allow`).
2. If any reject matches, the call is rejected (`explicit_reject`). A
   whole-tool reject vetoes all narrower allows.
3. Otherwise a whole-tool allow or **any** matching field allow grants
   (`matched_allow`). Independent allow clauses are alternatives, not
   combined constraints.
4. Otherwise the call is rejected (`no_allow`).

Clause order never changes the outcome. A rejected call returns
`status: "error"`, `type: "permission_denied"`, and a fixed message; the Run
continues with other permitted work.

## Matching

- **Literal** is a case-sensitive substring match; regex metacharacters are
  literal. For the native Bash `command` field only, each run of whitespace in
  the literal matches one or more ECMAScript whitespace characters (tabs,
  newlines, space, the Unicode spaces, and the byte-order mark), including when
  an all-fields reject visits `command`. Other fields preserve whitespace
  exactly.
- **Regex** is case-sensitive, unanchored search over the selected string. The
  engine is bounded RE2-compatible JavaScript (`re2js`); backreferences and
  lookbehind are refused at startup, and matching never falls back to
  backtracking. Add `^`/`$` or inline flags (`(?i)`, `(?m)`, `(?s)`) as needed.
- **Field** matches an own top-level string property; an omitted, `null`,
  boolean, numeric, object, or array value never matches.
- **allFields** traverses every submitted string value in nested objects and
  arrays. Object keys are not values, non-strings are not stringified, and
  values are never concatenated. `allFields` cannot grant an allow.
- Values are matched as **submitted after schema validation**, not
  schema-inserted defaults or transform outputs.

For native `read`, `edit`, and `write`, the `path` value is projected to its
logical locator before matching: a `kb://` locator is re-encoded once to
`kb://<space-id>/<encoded-path>`, a `skill://` locator to its canonical
identity, a `file://` or `file:` alias to the canonical `machine://` locator of
its absolute path on the current Machine, a bare absolute path likewise, a
`machine://` locator to its canonical form with the path decoded once, a
`projects://` locator to its canonical Project resource, with the
scheme and UUID lowercased and the root alias `projects:///` folded to
`projects://`, and a web locator to the URL its request will use, down to the
host case, port, escapes, and fragment, as [web
locators](../reference/locators/web.md#form) describes. A relative path is
resolved lexically against the Workspace root on its Machine first. No
filesystem or backing path is resolved during permission evaluation, and
arbitrary MCP values receive no native normalization.

For `chat://`, matching uses the canonical selector-free resource. The
collection and Chat index keep their canonical forms. A message read keeps its
message sequence in the resource identity while dropping its `L` line selector.
An exact allow for the collection address does not inherit to Chat indexes or
messages. A prefix regex such as `^chat://` matches every canonical Chat resource.

A `read` is matched **without its read selector**, on every source: the direct
path, a `file:` alias, a `machine://` locator, a `kb://` or `skill://` locator, a
`projects://` locator, a web locator, and the Workspace-relative path after
resolution. Nothing else is
removed from the text — a submitted web fragment stays in the submitted pass,
while the parsed/requested web projection drops it. A clause therefore names
the resource, not the window into it, so `^machine://devl/srv/docs/guide\.md$` admits
`machine://devl/srv/docs/guide.md:10-20`, and a clause written against the selector spelling
such as `:raw` matches no split-off read selector; it can still match ordinary
URL text such as `#x:raw` or `?x=:raw`, which is not a selector. An
instruction import whose canonical path differs is also evaluated against
`read` on its first page, and a reject denies the import. Three consequences
are worth knowing:

- Admission is text-only, so an exact allow for `machine://devl/srv/docs/README` also admits
  a read of a literal file named `README:raw` when one exists.
- A selector-shaped literal filename cannot be singled out by a `read` reject.
  `^machine://devl/data/report$` matches `machine://devl/data/report:2024` after selector removal, so that
  read is refused. But `^machine://devl/data/report:2024$` matches nothing for `read`, so it
  cannot single out that literal file apart from `machine://devl/data/report`; when an allow
  names the resource, admission succeeds and the tool reads the literal
  file. Scope a reject to the resource, not to a selector spelling.
- `edit` and `write` are the exception: a mutation takes its path literally,
  so any selector-shaped suffix stays in every text they are matched on,
  including the decoded alias. `^machine://devl/srv/app/config\.json$` admits the write of
  `machine://devl/srv/app/config.json` and refuses `machine://devl/srv/app/config.json:1-5`, which names a
  different file.

The shapes the selector grammar adds — a lettered member (`notes.md:L5`), a
reserved `P` or `M` member (`secret:P3`, `-M2`), the misplaced `L-5`, and a
pasted line-and-column (`report:12:5`) — are removed before matching like any
other selector. A reject aimed at such a literal name must therefore end in
`([/\\]|$|:)`, as the recommended rules do: `secret:P3$` sees only `secret`
after removal and matches nothing.

An allow is decided on the canonical locator, with its Machine name. A rule
that names one Machine therefore does not admit the same path on another. A
reject also sees the submitted text, the canonical locator, and the projected
path without the scheme and Machine name, so an older reject written as
`^\/etc\/` still refuses every spelling. A regex clause on a path parameter
that begins with `^/` fails startup and names the group, the list, and the
clause index.

The `:` alternative in the F1-F3 credential terminators stays load-bearing for
the same reason: those rows also guard `edit`, `write`, and
`enter_workspace`, where nothing is removed, and a colon-bearing name outside
the read selector grammar, such as `/home/u/.ssh:old`, keeps its suffix in a
`read`'s matched text, so F1 still catches it. F4 keeps catching a credential
file a read selects into, because the selector is gone before the clause sees
the text: `read /srv/.env:raw` on `devl` is matched as
`machine://devl/srv/.env`.

## Worktree creation and environment files

A worktree entry that creates a worktree copies the files that the source
checkout's `.worktreeinclude` file selects. The creation decisions authorize
that copy. The daemon does not call the `read` or `write` groups for each file,
and no extra entry is needed. A `read` reject on the source path
therefore does not stop the copy. A file such as `.env` can land in the new
worktree even when `read` rejects it at the source.

A copy does not carry a read reject to its destination. A later `read` of the
copied file is decided by the groups for its destination path, and an allow
there returns the contents to model context. Cover each destination when you
restrict reads: the `.stead-worktrees` directory beside each clone, or the
`worktree_base` of a main checkout. A reject such as F4 in the portable policy
below matches the copied `.env` only when its clause also matches the
destination path.

A read-only model Run still cannot create a worktree. An owner who creates a
Chat in a worktree passes the same decisions as before. See [environment
files](../reference/tools/enter-workspace.md#environment-files) for matching and
failures, and [Worktree creation authorizes environment
copying](../../adr/2026-11-28-worktree-creation-authorizes-environment-copying.md)
for the reason.

## Bypass

A `bypass` Run evaluates no group, so every offered built-in tool is callable.
A tool that is not offered, because `tools.permissions` fully denies it or its
prerequisite is not configured, stays uncallable.

An effective `bypass` mode also admits an instruction import's canonical-path
`read` evaluation when it differs from the resolved path. The first page read
records the resulting derived `canonical` decision. See [permission
modes](../reference/permission-modes.md) for the mode's full scope.

## Limits

Code-owned, not operator-configurable:

| Bound                          | Value  |
| ------------------------------ | ------ |
| Permission groups              | 256    |
| Total clauses (booleans count) | 1,024  |
| Pattern size (UTF-8 bytes)     | 4,096  |
| Selected string content/call   | 1 MiB  |
| Values visited/call            | 65,536 |
| Container depth/call           | 64     |

Exceeding a per-call bound rejects (`input_limit`) without executing, even if
an allow already matched. Invalid or unsupported patterns, unknown ids, and
malformed clauses fail startup before the process serves requests or claims
jobs.

## Recommended portable policy and replacement

There is no built-in policy: omitting `tools.permissions` rejects every call.
The example has ten code-owned permission groups. Nine allow a whole tool:
`bash`, `stop`, `read`, `edit`, `write`, `knowledge_search`,
`search_conversations`, `wait`, and `exit_workspace`. The
`enter_workspace.path` group allows trusted roots. The map has reject clauses.
The `B` rows recognize common destructive host operations. The `F` rows cover
credential locations and web addresses. The `W` rows cover Workspace control
files. The `E` rows name roots the Workspace group should not admit. The rules
are textual, not a sandbox, and quoted mentions match. See [web
reads](web-read.md#enabling) for when to copy F5a-F5f and F7, and [native
files](native-files.md#workspace-entry) for the trust granted by an admitted
Workspace root.

| ID  | Tool/field                                                     | Matcher | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | -------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| B1  | `bash.command`                                                 | regex   | `(^\|[^A-Za-z0-9_])(sudo\|shutdown\|reboot\|halt\|poweroff\|mkfs([.][A-Za-z0-9_-]+)?)(\s\|$)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| B2  | `bash.command`                                                 | regex   | `\brm\s+(?:(?:-[A-Za-z]*[rR][A-Za-z]*[fF][A-Za-z]*\|-[A-Za-z]*[fF][A-Za-z]*[rR][A-Za-z]*\|-[A-Za-z]*[rR][A-Za-z]*\s+-[A-Za-z]*[fF][A-Za-z]*\|-[A-Za-z]*[fF][A-Za-z]*\s+-[A-Za-z]*[rR][A-Za-z]*\|--recursive\s+(?:--force\|-f)\|--force\s+(?:--recursive\|-r))\s+(?:--no-preserve-root\s+)?\|--no-preserve-root\s+(?:-[A-Za-z]*[rR][A-Za-z]*[fF][A-Za-z]*\|-[A-Za-z]*[fF][A-Za-z]*[rR][A-Za-z]*\|-[A-Za-z]*[rR][A-Za-z]*\s+-[A-Za-z]*[fF][A-Za-z]*\|-[A-Za-z]*[fF][A-Za-z]*\s+-[A-Za-z]*[rR][A-Za-z]*\|--recursive\s+(?:--force\|-f)\|--force\s+(?:--recursive\|-r))\s+)(?:--\s+)?['"]?(?://?\*?\|~(?:\*\|//?\*?)?\|\$HOME(?:/\*?)?\|\$\{{HOME\}(?://?\*?)?)['"]?($\|[\s;&\|])` |
| B3  | `bash.command`                                                 | regex   | `\bdd\s+[^\r\n;&\|]*\bof=/dev/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| B4  | `bash.command`                                                 | literal | `diskutil erase`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| B5  | `bash.command`                                                 | literal | `diskutil apfs delete`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| B6  | `bash.command`                                                 | literal | `git reset --hard`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| B7  | `bash.command`                                                 | literal | `chmod -R 777`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| B8  | `bash.command`                                                 | regex   | `\b(curl\|wget)\s+[^\r\n;\|]*\x7c\s*(ba\|z\|da\|k)?sh(\s\|$)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| F1  | `read.path`, `edit.path`, `write.path`, `enter_workspace.path` | regex   | `(^\|[/\\])(\.ssh\|\.aws\|\.azure\|\.gnupg\|\.kube)([/\\]\|$\|:)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| F2  | `read.path`, `edit.path`, `write.path`, `enter_workspace.path` | regex   | `(^\|[/\\])(\.git-credentials\|\.npmrc\|\.pypirc)([/\\]\|$\|:)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| F3  | `read.path`, `edit.path`, `write.path`, `enter_workspace.path` | regex   | `(^\|[/\\])(\.docker[/\\]config\.json\|\.gem[/\\]credentials\|\.config[/\\]gh)([/\\]\|$\|:)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| F4  | `read.path`                                                    | regex   | `(^\|[/\\])\.env($\|:\|\.(local\|development\|production\|staging\|test)(\.local)?($\|:))`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| F5a | `read.path`                                                    | regex   | `^http://(?:[1-9]\|1[1-9]\|[2-9]\d\|10[1-9]\|11\d\|12[0-689]\|1[3-5]\d\|16[0-8]\|17[013-9]\|18\d\|19[013-9]\|2[0-4]\d\|25[0-5])\.\d{1,3}\.\d{1,3}\.\d{1,3}[:/]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| F5b | `read.path`                                                    | regex   | `^http://100\.(?:\d\|[1-5]\d\|6[0-3]\|12[89]\|1[3-9]\d\|2\d\d)\.\d{1,3}\.\d{1,3}[:/]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| F5c | `read.path`                                                    | regex   | `^http://169\.(?:\d\|[1-9]\d\|1\d\d\|2[0-4]\d\|25[0-35])\.\d{1,3}\.\d{1,3}[:/]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| F5d | `read.path`                                                    | regex   | `^http://172\.(?:\d\|1[0-5]\|3[2-9]\|[4-9]\d\|1\d\d\|2\d\d)\.\d{1,3}\.\d{1,3}[:/]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| F5e | `read.path`                                                    | regex   | `^http://192\.(?:\d\|[1-9]\d\|1[0-5]\d\|16[0-79]\|1[7-9]\d\|2\d\d)\.\d{1,3}\.\d{1,3}[:/]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| F5f | `read.path`                                                    | regex   | `^http://\[(?:::(?:[02-9a-f]\|1[^\]])\|(?:[0-9a-f]{1,3}\|[0-9a-e][0-9a-f]{3}\|f[0-9abf][0-9a-f]{2}\|fe[0-7c-f][0-9a-f]):)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| F6  | `read.path`                                                    | regex   | `^https?://([^/]*\.)?grokipedia\.com\.?([/:]\|$)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| F7  | `read.path`                                                    | regex   | `^https?://(?:169\.254\.169\.254\|169\.254\.170\.2\|169\.254\.0\.23\|100\.100\.100\.200\|\[fd00:ec2::254\])[:/]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| W1  | `edit.path`, `write.path`                                      | regex   | `(?i)(^\|[/\\])\.mcp\.json$`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| W2  | `edit.path`, `write.path`                                      | regex   | `(?i)(^\|[/\\])\.(stead\|agents\|claude)[/\\]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| E1  | `enter_workspace.path`                                         | regex   | `(^\|[/\\])node_modules([/\\]\|$)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| E2  | `enter_workspace.path`                                         | regex   | `^machine://[^/]+/(tmp\|var/tmp)(/\|$)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| E3  | `enter_workspace.path`                                         | regex   | `(^\|[/\\])Downloads([/\\]\|$)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

A supplied `tools.permissions` **is the complete policy** — there is no merge
and no default to inherit. Copy the map from the example, keep every group you
intend to retain, and note that `{}` rejects every call. Every MCP tool needs
its own explicit group; a newly discovered MCP tool is rejected until one is
supplied.

What to keep portable vs local:

- Destructive host commands and standard credential locations are portable
  defaults (the table above).
- Toolchain lists (`brew`, `composer`, `pnpm`, `docker`, `gh`), repository
  workflow preferences (`git push`, `--force`), MCP namespaces, and personal
  instruction-file exceptions are installation-specific. Keep them in an
  operator replacement map, not in shared configuration.
- Broad bans on `.key`/`.pem`, `secrets`/`credentials` directories,
  `docker-compose*.yml`, or `config/database.yml` obstruct routine inspection
  or miss files; make them explicit and local if you want them.

## Restricting reads to one domain

Replacing the group's whole-tool allow with field allows turns `read` into an
allowlist of authorities. Each clause is an alternative, not a combined
constraint, so local paths, Knowledge locators, skill locators, and one domain
coexist:

```jsonc
{
  "tools": {
    "permissions": {
      "read": {
        "allow": [
          { "field": "path", "regex": "^machine://" },
          { "field": "path", "regex": "^kb://" },
          { "field": "path", "regex": "^skill://" },
          { "field": "path", "regex": "^media://" },
          { "field": "path", "regex": "^artifact://" },
          { "field": "path", "regex": "^projects://" },
          { "field": "path", "regex": "^chat://" },
          { "field": "path", "regex": "^https://docs\\.example\\.com/" },
        ],
      },
    },
  },
}
```

With that group, reading `https://docs.example.com/guide` is admitted, and
reading `https://other.example/guide` is rejected as `no_allow` without a fetch.
The `^media://` clause admits a re-read of an image the Run owner holds
(another owner's id still returns `not_found`); without it every `media://`
read is rejected as `no_allow` before any lookup.
The `^machine://` and `^kb://` clauses admit `/etc/hosts` on the current Machine
and `kb://SPACE/notes/a.md`; a read you want blocked must be absent from the
allow list or denied by a reject clause. An anchored form such as
`^machine://devl/pub/` is tighter than `^machine://`.
The `^projects://` clause admits Project listings and detail reads. Without it
every Project read is rejected as `no_allow` before any datastore read. The
clause covers the Project resource only, not the checkout locators a detail
returns. See [Project reads](#project-reads).
The `^chat://` clause admits Chat collection, index, and message reads when
their canonical resource locator matches it. Without such a clause, every Chat
read is rejected as `no_allow` before any Chat lookup. A regex anchored to one
canonical Chat UUID and followed by `(?:/|$)` admits that index and its
messages. Chat reads remain owner-scoped even when a permission clause admits
them.
The domain allowlist must also name each rewrite origin: allowing the source
host does not admit the operator-declared target origin, because the target is
a separate derived locator.

What the clause matches is locator text, not an address:

- A `kb://` locator is projected before matching (path re-encoded); a web
  locator is matched twice, both times without its read selector, so
  `^https://docs\.example\.com/` admits `.../guide:raw` and
  `HTTPS://docs.example.com/guide` alike. A reject is the stricter of the two
  texts — a clause naming the host catches the encoded, uppercase,
  default-port, and root-dot spellings of it — while an allow is decided on the
  requested text, since that is the resource the call reaches. The two forms
  are described in [web
  reads](web-read.md#derived-locators-and-permission-admission).
- A derived locator earns its own allow: a redirect hop is a different
  resource, so an allowlist admits a hop only when one of its clauses names the
  hop's own text.
- Write a rule that should cover a resource regardless of the submitted or
  derived spelling in the decoded canonical form, for example `~user` rather
  than only `%7Euser`.
- An allow admits the locator text, not the address its hostname resolves to;
  each resolved address is separately evaluated against rejects. A host's
  root dot is dropped before matching, for a submitted locator and for a
  redirect hop alike, so `https://docs.example.com./` is matched and
  requested as `https://docs.example.com/`; the recommended grokipedia clause
  keeps its `\.?` anyway, because an operator's own clause should not depend
  on that normalization.
- An address reject can cover one server across names, for example
  `^https?://10\.67\.88\.60/private`. Use `(?i)` for a case-insensitive
  server. Because some servers merge `//` or treat `..;` specially, a
  path-scoped rule can miss the resource the server serves; scope a sensitive
  address by origin instead of path when that is the boundary you need.

## Project reads

`projects://` is a `read` authority like a path on a Machine or a Knowledge locator. It
uses the same `read` group, and it needs no Machine. A process without a
reachable Machine still serves Project reads, and no Workspace has to be
entered.

The group decides the canonical Project resource, without its read selector.
Three forms share one clause:

| Submitted form                | Canonical resource    | Returns                       |
| ----------------------------- | --------------------- | ----------------------------- |
| `projects://`, `projects:///` | `projects://`         | the owner's active Projects   |
| `PROJECTS://archived`         | `projects://archived` | the owner's archived Projects |
| `PROJECTS://<UUID>`           | `projects://<uuid>`   | one Project                   |

Write the clause against the lowercase canonical text. One clause then covers
the uppercase spellings, the root alias, and a selector such as `:raw:1-10`.
This group admits both listings and every detail except one named Project:

```json
{
  "tools": {
    "permissions": {
      "read": {
        "allow": [{ "field": "path", "regex": "^projects://" }],
        "reject": [
          {
            "field": "path",
            "literal": "projects://0f8fad5b-d9cb-469f-a165-70867728950e"
          }
        ]
      }
    }
  }
}
```

The reject matches `PROJECTS://0F8FAD5B-D9CB-469F-A165-70867728950E:raw` too,
because the group sees the lowercase canonical resource without its selector.

A detail read returns only a Project the Run owner owns. Another owner's UUID
and a missing UUID both answer `not_found`, and a rejected locator reads no
Project row.

### Returned checkout locations

A detail read returns the checkout locators the owner registered for the
Project's linked repositories. Each is a canonical
`machine://<name>/<path>` locator, and the result
labels it registered and unverified. Admitting `projects://<uuid>` grants no
access to them. A later `read`, `grep` scope, or `enter_workspace` call is
decided by its own group on its own submitted locator.

The result derives no SSH configuration, daemon root, Knowledge backing path,
or prompt-file path from operator configuration. It also compares none of them.
A registered locator whose text equals a configured private path returns as
registered, with no label, binding, or other sign that it matches
configuration. The detail states registration as its only provenance, and it
performs no filesystem probe, git command, or Machine contact. See [Project
locators](../reference/locators/projects.md).

## Applying, recovery, and rollback

The policy is compiled and frozen at process startup. Editing the [instance
configuration](index.md) has no effect until the affected API and worker
processes restart. Each new invocation — including calls from Runs queued under
an earlier policy — uses the executing process's current policy. Tool
declarations and availability catalogs are not rebound by a permission change.

A rejected call is a non-fatal observation: no tool runs, no native
attempt is created, and the Run continues. A permission decision is recorded
on owner-scoped tool activity and the stored tool part as an opaque policy
instance id, decision, static reason, and clause reference — never rule text,
matched fragments, or absolute paths. This metadata is excluded from model replay,
public shares, exports, and search. The id is regenerated on every restart and
carries no information about interpolated values.

Roll back by restoring the previous binary together with its compatible
configuration. The previous binary does not accept the `tools.permissions`
key; rolling back also removes this call gate, which is an explicit operator
decision.
