---
"api": minor
"@workspace/machine-protocol": major
---

- A Machine registers one `paths` list instead of `roots`. An entry ending in
  `/**` admits a directory and its descendants, and any other entry admits one
  exact file for stat, read, edit, and write, without allowing a directory
  listing, search, Workspace entry, or git operation. `llame-machine paths add`,
  `paths remove`, and `paths list` replace the `roots` commands, and
  `llame-machine paths migrate` converts an existing configuration, backs it up
  to `config.toml.bak`, and preserves its limits. A configuration that still has
  `roots` fails startup with a diagnostic naming the command. The daemon reports
  `LLAME.md` beside its `config.toml` as the Machine instruction file, and the
  `ListPaths` response carries one ordered list with explicit scope and that path.
  `paths.list` replaces `roots.list` without a legacy payload fallback. Protocol
  version is 9, and the hub keeps exact entries out of Workspace anchors and
  status disks while listing both kinds under `machine://<name>`.
