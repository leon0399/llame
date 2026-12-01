## Why

A Workspace selects where tools start, but the model can still switch it or direct a native edit elsewhere. Owners need a guard against edits to the wrong checkout without giving up Bash for builds and tests.

## What Changes

This amendment replaces the persisted Run scope in [merged proposal #2050](https://github.com/leon0399/llame/pull/2050). [Implementation #2054](https://github.com/leon0399/llame/pull/2054) remains draft and paused until the owner approves this amendment's published revision. Approval permits implementation to resume without requiring this amendment to merge first.

- Keep one Chat Workspace object: `{ root: string | null, pin: 'workspace-write' | null }`. The canonical `machine://` root identifies Machine and directory. Keep the existing generation internally, not inside the pin.
- Runs inherit Chat Workspace state into execution context. Do not persist a separate Run scope snapshot. Serialize owner changes with admission and refuse changes while any Run is nonterminal, including queued and waiting Runs.
- Detach retains the pin with a null root. Recovery fails closed if it cannot load Workspace state. A temporary outage does not clear root or pin.
- Reserve `workspace-only` for separate future design, not as an accepted mode here. Neither mode describes process confinement.

- Add **Pin Workspace** and **Unpin Workspace** to the owner controls for a Chat's existing Workspace. The pin persists across Runs and does not change the root.
- Refuse model requests to enter, switch, create a worktree, or exit while the binding is pinned. Refuse covered calls if the pinned scope cannot be verified.
- Check the original projected path and the Machine-resolved destination for Machine `edit` and `write`. Check the Machine and both forms of the working directory for `bash`. Existing policies and registered roots still apply.
- Show the pin and its limits to the owner and model. This feature does not inspect shell commands, confine processes, or change read, Knowledge, or connector grants.

## Capabilities

### New Capabilities

- `workspace-pin`: Owner control of a binding restriction and Hub admission for the covered tools.

### Modified Capabilities

- `owner-chat-forks`: the fork copy rule names the Workspace pin, and the inherited-pin exclusion names the Chat pin. The new capability adds an admission restriction to the existing Workspace, permissions, native-file, and Bash contracts.

## Impact

- [Feature issue #2048](https://github.com/leon0399/llame/issues/2048) records the agreed scope. [Decision #1803](https://github.com/leon0399/llame/issues/1803#issuecomment-6985977686) separates admission from confinement.
- Chat state, Run admission and recovery, Workspace controls, and Hub tool admission change. No Sandbox, subagent, or provisioned Machine ships here. Multi-root pin behavior is also out of scope.
- Acceptance: an admitted `edit` to `src/foo.ts` and `bash` with the Workspace as its working directory can run. A direct Machine `edit` or `write` to a sibling, including through a symbolic link, and Bash with that sibling as its working directory cannot start. The check runs before dispatch; a concurrent path change after it stays outside this guarantee.
