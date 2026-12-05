---
type: Reference
title: Antigravity CLI
description: Google's terminal agent exposes tool results, child identities, and usage in a headless event stream.
tags: [coding-agents, peer-execution, observability]
status: stable
resource: https://github.com/google-antigravity/antigravity-sdk-python/tree/97c5c53d0741c601ea8c2401497cad3b5ee8dc98
observed:
  date: "2026-12-05"
  revision: "97c5c53d0741c601ea8c2401497cad3b5ee8dc98"
sources:
  - id: headless
    resource: https://antigravity.google/docs/cli/headless/
  - id: transport
    resource: "https://github.com/google-antigravity/antigravity-sdk-python/blob/97c5c53d0741c601ea8c2401497cad3b5ee8dc98/google/antigravity/connections/local/local_connection.py#L1634-L1695"
    title: "Local harness subprocess and WebSocket handshake"
  - id: consumer
    resource: "https://github.com/google-antigravity/antigravity-sdk-python/blob/97c5c53d0741c601ea8c2401497cad3b5ee8dc98/google/antigravity/connections/local/local_connection.py#L504-L567"
    title: "Single consumer, errors and queue drain"
  - id: policies
    resource: "https://github.com/google-antigravity/antigravity-sdk-python/blob/97c5c53d0741c601ea8c2401497cad3b5ee8dc98/google/antigravity/hooks/policy.py#L837-L853"
    title: "Static versus dynamic policy decisions"
  - id: ordering
    resource: "https://github.com/google-antigravity/antigravity-sdk-python/blob/97c5c53d0741c601ea8c2401497cad3b5ee8dc98/google/antigravity/hooks/policy.py#L935-L983"
    title: "Policy ordering and registration checks"
  - id: catalog
    resource: "https://github.com/google-antigravity/antigravity-sdk-python/blob/97c5c53d0741c601ea8c2401497cad3b5ee8dc98/google/antigravity/hooks/policy.py#L33-L49"
    title: "Denied tools versus disabled capabilities"
---

# Antigravity CLI

`agy -p` executes a prompt without a terminal UI. In `stream-json` mode it emits `init`, `step_update`, and `result`. Tool steps can carry the arguments, output, or typed error. Subagent steps name the child, its role, conversation, and workspaces. The final result separates status from response text and reports token usage.[^headless]

A peer adapter could distinguish an unsuccessful command from an agent's later claim of success without parsing its prose. It could also charge child work to the parent rather than mistaking a short parent transcript for cheap execution. An adapter would still need to verify which child costs the totals include. The example stream is not a durability guarantee.[^headless]

The [index study](../tool-harness/2026-12-05-coding-agent-index.md) covers Neon in Antigravity CLI, not Gemini CLI or the Antigravity IDE. The public CLI contract does not establish whether the evaluator's tasks used subagents. We did not run the CLI.

## The CLI and the Python SDK have different wires

The Neon result uses `agy` 1.5.8. The headless CLI contract above is newline-delimited JSON. Google's Python SDK instead starts a `localharness` binary. It writes a length-prefixed protobuf configuration containing a storage directory and client information, reads the returned port and connection key, then connects a WebSocket. A failed handshake kills and reaps the child.[^transport] Treating one protocol as the implementation of the other would misidentify both the executable and the evidence.

## Who may change the candidate patch?

Google's [Boost workflow](https://antigravity.google/docs/boost/) routes an explicit `/boost` request to implementation or investigation. The first worker produces a candidate. Later workers can challenge it, edit it and rerun tests. The parent checks the resulting changes and test record against the original requirements. It can start another round instead of accepting the last worker's report.

This differs from Copilot's tool-less critic. Boost separates the workers' conversation contexts, but they use the same workspace. A second worker can repair a defect and can also invalidate the first worker's test result. For Stead, bind verification evidence to the revision tested. Do not treat a previous green check as proof for a later patch. Google documents Boost as an explicit mode, not the default path for the Neon row.

## Idle, errors, and lost observations

`receive_steps()` allows one consumer. It raises a cancellation exception on a cancelled idle connection, yields steps, and propagates selected system errors after yielding their error step. `wait_for_idle()` instead waits for idle and drains the remaining queue without returning its steps.[^consumer] A host that waits first and reads later can discard the very tool evidence needed to justify the reply. A Stead adapter should consume events once, persist what it needs, and notify other observers from its own stream.

## Tool eligibility and decisions

The SDK distinguishes disabling a tool from denying a call. A denied tool remains visible and the model can spend another step trying it. A disabled capability leaves the catalog.[^catalog] Static rules can run inside `localharness`. Conditional rules and approval callbacks can cross back into the SDK by rule ID.[^policies]

The Python evaluator sorts an exact tool name before a group wildcard and a global wildcard. Within a scope it orders deny, ask, then allow. Registration rejects an ask rule without a handler and an MCP policy without the server definitions needed to match it.[^ordering] Stead's reject precedence is its own contract: copying Google's evaluation order could change the decision for an exact allow and a broad reject.

These are inspectable adapter and policy behaviors. The source does not identify which tools, subprocess transport, or policy rules the benchmark configured for Neon. We did not run `agy` or a model.

The [versioned vendor excerpts](../tool-harness/2026-12-05-coding-agent-vendor-evidence.json) preserve the passages cited here under `headless`, `boost`. The `observed.revision` identifies the checkout, not those pages.

[^headless]: [Google, Antigravity CLI headless output and subagent events](https://antigravity.google/docs/cli/headless/).

[^transport]: [Local harness subprocess and WebSocket handshake](https://github.com/google-antigravity/antigravity-sdk-python/blob/97c5c53d0741c601ea8c2401497cad3b5ee8dc98/google/antigravity/connections/local/local_connection.py#L1634-L1695).

[^consumer]: [Single consumer, errors and queue drain](https://github.com/google-antigravity/antigravity-sdk-python/blob/97c5c53d0741c601ea8c2401497cad3b5ee8dc98/google/antigravity/connections/local/local_connection.py#L504-L567).

[^policies]: [Static versus dynamic policy decisions](https://github.com/google-antigravity/antigravity-sdk-python/blob/97c5c53d0741c601ea8c2401497cad3b5ee8dc98/google/antigravity/hooks/policy.py#L837-L853).

[^ordering]: [Policy ordering and registration checks](https://github.com/google-antigravity/antigravity-sdk-python/blob/97c5c53d0741c601ea8c2401497cad3b5ee8dc98/google/antigravity/hooks/policy.py#L935-L983).

[^catalog]: [Denied tools versus disabled capabilities](https://github.com/google-antigravity/antigravity-sdk-python/blob/97c5c53d0741c601ea8c2401497cad3b5ee8dc98/google/antigravity/hooks/policy.py#L33-L49).
