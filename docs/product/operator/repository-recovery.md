---
summary: "Recover unresolved execution paths and worktree removals after Machine quiescence, and deploy or roll back path protection"
read_when:
  - a worktree reports an unknown or incomplete removal outcome
  - a terminal Run or lost job still protects a filesystem location
  - you are deploying or rolling back execution-path protection
behavior:
  - ../reference/tools/enter-workspace.md
---

# Repository recovery

These commands require the operator environment, API database credentials,
and the configured connection to the recorded Machine.
They are not owner HTTP actions.
They inspect state and resolve records without deleting files or replaying effects.

## Establish quiescence

Schedule a maintenance interruption on the recorded Machine.
Stop new execution admission and drain the API and workers that can dispatch there.
Confirm that Runs, native attempts, bash jobs, and relevant MCP sessions have stopped.
A cancellation request or terminal database Run does not establish that fact.

Restart the daemon while preserving its installation identity and configuration.
Keep normal execution admission stopped throughout reconciliation.
Do not forget or rebind the Machine to make an identity mismatch disappear.
The commands refuse a different Machine instance, active executor state,
or unavailable inspection.

## Find the exact record

Use an administrative database session with the verified owner's tenant identity.
This example is read-only and selects identifiers rather than host paths.

```sql
BEGIN READ ONLY;
SELECT set_config('app.current_user_id', '<owner-user-id>', true);
SELECT id, state, machine_name, created_at
FROM checkout_removal_operations
ORDER BY created_at DESC LIMIT 50;
SELECT id, state, machine_name
FROM execution_path_uses
WHERE run_id = '<run-id>'::uuid;
SELECT id, state, machine_name
FROM execution_path_uses
WHERE chat_id = '<chat-id>'::uuid;
ROLLBACK;
```

Keep the exact operation or use identifier for the command below.
Match its Machine and creation time to the request.
Terminal records remain relevant when evidence-release acknowledgement failed.
Do not delete protection rows or change their state manually.

## Resolve a removal

```bash
pnpm --filter api repositories:resolve-removal \
  --operation-id <operation-id> --confirm-machine-quiescent
```

The flag attests that the maintenance procedure above has completed.
The command records the operator's OS identity and the attestation time.
It checks the recorded Machine and performs fresh filesystem and Git inspection.

An absent directory and absent Git registration resolve as removed.
An intact directory and matching registration resolve as failed removal.
A partial or unreadable result retains protection.
A daemon receipt that still reports pending also prevents resolution.
An expired receipt or restarted daemon never authorizes mutation replay.

For an incomplete result, repair directory and registration consistency during
the same maintenance interruption, then repeat the command.
The command never repairs Git metadata, prunes registrations, unlocks a worktree,
or removes a directory itself.
A repeat after a failed evidence-release acknowledgement retries cleanup only.

## Resolve an execution path use

```bash
pnpm --filter api repositories:resolve-path-use \
  --use-id <use-id> --confirm-machine-quiescent
```

For a Run-bound use, the originating Run must be terminal.
An empty Chat's worktree setup uses its Chat creation identity instead.
Its creation request must be inactive, and the Chat must have no active Run.
Linked jobs must be terminal or lost, and read-only daemon checks must not
report an active process or an unproved cancellation.
The attestation remains necessary when a restart removed the daemon's record.
The command settles only the named use and preserves unrelated protection.
It never cancels a Run or terminates a process.

Resume normal admission only after all required records have been reconciled.

## Deploy and roll back

Drain pre-guard Runs and processes before enabling this release.
Old executions do not acquire protection records retroactively.
Keep their Chats, history, and job records while establishing settlement.

Apply the additive migrations, then provision the privileged functions.
Use `pnpm db:migrate` followed by `pnpm db:provision-rls`.
Never use `pnpm db:reset` for this upgrade.
Deploy matching hub and daemon protocol releases together before reopening admission.

For rollback, stop new admission and establish quiescence again.
Resolve pending, unknown, and incomplete records before starting older code.
Preserve the protection tables and audit records.
Restore matching hub and daemon releases together.
An older runtime must not resume execution while unresolved protection remains.
