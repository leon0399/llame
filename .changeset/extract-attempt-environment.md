---
---

- Move the Workspace binding re-check and Workspace MCP preparation (`prepareWorkspace`, `detachWorkspace`, `startWorkspaceMcp`, `beginWorkspaceAttempt`, `attemptDynamicResolver`, `workspaceMcpKey`) out of `RunExecutionService` into `AttemptWorkspace` (`apps/api/src/runs/execution/`). Six methods move unchanged; `RunExecutionService` no longer injects the dynamic tool resolver. `RunNotRunnableError` moves to its own module and is re-exported from the service. These logs now carry the `AttemptWorkspace` logger name.
- Move the process-wide `ssh://` transport (its construction from the `ssh` section and its teardown) out of `RunExecutionService` into `SshTransport` (`apps/api/src/ssh/`), which implements `OnModuleDestroy`. The services that read the client take it from the transport, so one owner disposes it. The service lifecycle tests move to `ssh-transport.service.test.ts`.
