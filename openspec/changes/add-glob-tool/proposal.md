# Proposal

## Why

A model cannot use `grep` to find project directories by name. In [#1397](https://github.com/usestead/stead/issues/1397), a content search missed the SenseShift directories and spent its budget on an unrelated tree. [#1510](https://github.com/usestead/stead/issues/1510) adds a native name search without requiring shell access.

## What Changes

- Add a read-only `glob` tool. One relative `pattern` applies to each directory in `scopes`. Match regular files and directories on Machines, including the host Machine.
- Reuse the `grep` wildcard grammar, Machine walk policy, and scope admission model. Apply the `glob` permission group to each scope and the `read` group to each result.
- Return locators that `read` accepts. Distinguish a complete result from a partial walk. Store results outside the inline bound in a Chat-owned artifact instead of asking the model to run another walk.
- Let `objective` order results that spill when the operator configures a rank model. Ranking changes order, not membership. The [issue decision](https://github.com/usestead/stead/issues/1510#issuecomment-7440886379) records why ranking ships in v1.

## Capabilities

### New Capabilities

- `glob-tool`: Machine path-name search, admission, result bounds, artifact continuation, and objective ranking.

### Modified Capabilities

None. `glob-tool` applies the existing walk policy. The shipped behavior of `read` and `grep` stays unchanged.

## Impact

The API registers `glob` through the internal tool SDK. The Machine daemon adds a path-only operation on the shared walker. The protocol bindings and fingerprint change. The tool adds a permission group, an optional rank-model setting, and operator and tool reference text. There is no database migration or new runtime dependency.

## Acceptance

- A single pattern finds both SenseShift directory locators and matching files on the host and a remote Machine.
- A denied scope causes no walk. A denied match does not reach inline text, an artifact, or a rank model.
- An ignored directory does not appear through a wildcard, but an explicitly admitted ignored directory can act as a scope.
- A zero-match deadline says the walk is incomplete. An inline overflow points to the same observation rather than starting another walk.
- A configured rank model can move a relevant filename into the inline head. Failed ranking falls back to canonical order without losing any result.

## Non-goals

No Knowledge, skill, web, SSH, or artifact scope. No file content scan, shell fallback, mtime ordering, ignore override flag, public cursor, or public plugin SDK. Do not change the default behavior of another tool.
