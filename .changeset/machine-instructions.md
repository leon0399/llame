---
"api": major
"web": patch
"@workspace/machine-protocol": major
---

- A Machine registers one `paths` list instead of `roots`. An entry ending in
  `/**` admits a directory and its descendants, and any other entry admits one
  exact file for stat, read, edit, and write, without allowing a directory
  listing, search, Workspace entry, or git operation. `stead-machine paths add`,
  `paths remove`, and `paths list` replace the `roots` commands. Operators must
  replace existing `roots` entries with recursive `paths` entries manually and
  preserve their limits. The daemon rejects `roots` as an unknown field, with no
  migration command or automatic repair. The daemon reports
  `STEAD.md` beside its `config.toml` as the Machine instruction file, and the
  `ListPaths` response carries one ordered list with explicit scope and that path.
  `paths.list` replaces `roots.list` without a legacy payload fallback. Protocol
  version is 9, and the hub keeps exact entries out of Workspace anchors and
  status disks while listing both kinds under `machine://<name>`.
- Machine REST responses and live records replace `roots` with `directoryRoots`
  and `facts.rootDisks` with `facts.directoryFilesystems`. Each filesystem record
  uses `directory` instead of `root`. No compatibility aliases remain. The UI
  labels these values "Registered directory trees" and "Filesystem capacity".
  Exact file entries remain excluded. Capacities describe the filesystem that
  contains each directory, not a mount-point inventory, and are never summed.
- Existing instruction triggers load the reported Machine instruction file
  through the audited reader before directory chains, including exact targets
  outside directory roots. It provides shared environment guidance for every
  owner working on that Machine, below owner requests and narrower files.
  Normal file permissions govern access without exposing the configuration
  directory. Canonical Machine identities dedupe loads per compaction epoch.
  Imports, the 32 KiB UTF-8 bound, neutralization, owner-visible metadata, and
  stored-text replay use the existing instruction pipeline. An edit takes
  effect at the next eligible epoch load, not in a stored block.
