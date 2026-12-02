# Migration instructions

Use one migration per PR unless multiple migrations are necessary. Finish the
schema changes, then generate one migration for the PR. Consolidate intermediate
unreleased migrations before review; explain any necessary exception in the PR.

Never squash, rename, or modify migrations applied to a persistent database.
Regenerate consolidated snapshots with Drizzle from the unchanged parent
migration history, and preserve manual security SQL and forced RLS.
