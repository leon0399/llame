# Machine protocol instructions

## Unreleased versions

Reserve at most one protocol-version increment for an unreleased release.
Reuse that number across all subsequent schema changes, fixes, review rounds,
branches, and stacked PR layers until it ships to users.
Regenerate the fingerprint and bindings when the schema changes, without
incrementing the reserved version again.

Before changing the version, identify the last released version and any number
already reserved by unreleased work. A merge alone does not establish a release.
Increment again only after that version ships, or when Leo explicitly requests
a separate version.
