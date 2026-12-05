# Tool harness

Research on Stead's tool loop, MCP transports, code-mode tools, typed judgments,
question-directed reads, permission classification, prompt caching, decision APIs
and extraction models.

## Studies

- [#215 transport research — MCP Streamable HTTP: spec, client libraries, peers](./2026-08-07-mcp-transport.md) - Reads the current MCP spec, the installed ai and @ai-sdk/mcp sources, and peer MCP consumers to name the Streamable HTTP gaps Stead must build, and confirms no #214 decision needs reopening.
- [#214 harness audit — Stead's tool loop vs. best practice and four peer harnesses](./2026-08-07-214-harness-audit.md) - Audits Stead's tool loop against the agents-best-practices references and four peer harnesses, ranking findings by leverage and recording which open decisions were built, deferred, or settled elsewhere.
- [Code-driven tool calling (eval tool): prior art and issue plan](./2026-09-14-code-mode-eval-tool.md) - Compares eval and code-mode tools across peer harnesses, maps Stead seams, and records the phase-1 decisions and issue plan for a Bun-backed eval tool.
- [stdio MCP research — config surface, transport gaps, peer practice](./2026-08-12-mcp-stdio.md) - Examines the stdio MCP config surface, process lifecycle, and transport gaps against installed SDKs and four peer products, finding the authorization contract unchanged and the official transport sufficient to adopt.
- [Provider prompt caching, explicit cache boundaries, and Stead's dynamic context](./2026-09-26-prompt-cache-boundaries.md) - How provider KV/prefix caches decide what is reusable, where Stead's per-turn and per-chat context sits in the request, and whether it prevents cache sharing between conversations.
- [Decision APIs](./2026-10-08-decision-apis.md) - OpenAI /v1/decisions and the decisionapi.net gateway: typed predicate, choice and score answers, refusal, pricing, and Stead applications, with egress, determinism and decision-is-not-authorization cautions.
- [System One extraction models](./2026-10-27-system-one-extraction.md) - Cloudflare's Clairic: typed spans, values, estimates and forecasts in one input-priced pass, composition with decision models, decision-gated RAG, and Stead applications U32-U39 including a future bundled mail client.
- [The decision-model landscape](./2026-11-05-decision-model-landscape.md) - Decision models as one model class with many hosted members, open-weight releases, wrappers and local serving options, their licences and measured limits, and the provider-neutral decision lane Stead would need to use any of them.
- [Objective-ranked results with offloaded artifacts](./2026-11-02-objective-rerank-engine.md) - Whether every search tool should rank its whole result by a model-supplied objective, show the most suitable findings inline, and offload the rest to an `artifact://` snapshot instead of a cursor: prior art, costs, and a shared engine design.
- [Per-call overhead of Machine daemon tools](./2026-11-18-daemon-call-overhead.md) - Measures today's Node daemon process boundary and JSON serialization cost for `fs.read` and `fs.grep`, without predicting Rust/gRPC performance.
- [Jobs that outlive the Machine daemon](./2026-11-23-detached-jobs.md) - Compares process detachment, subreapers, pidfds, systemd transient units, tmux sessions and confinement interactions, with measured WSL2 probes; a later daemon can discover and watch a running job only while an external holder keeps it alive, and needs the holder to record its exit status.
- [gRPC over a child process stdio](./2026-11-24-grpc-over-stdio.md) - Tests Node HTTP/2 over a child pipe, tonic over incoming IO and Unix sockets, disconnect behavior, code generation and pipe-based RPC prior art.
- [Workspaces with several roots in agent tools](./2026-11-27-multi-root-workspaces.md) - Compares added-root permissions, instructions, naming and manifest-managed hub-spoke checkouts across agent CLIs and IDEs.
- [Model-chosen workspaces and skills from added roots](./2026-11-27-model-chosen-workspaces.md) - Compares model-triggered workspace changes across agent harnesses and skill discovery and collisions in oh-my-pi, Claude Code, Codex, Gemini CLI, and OpenCode.

- [What wins the Coding Agent Index v2.1?](./2026-12-05-coding-agent-index.md) compares Copilot Fusion with the terminal, repository-editing, and codebase-question contenders and checks Pi against the OMP catalog entry.

## Research bundles

- [System One and Jev](./2026-09-23-system-one-jev/index.md) - TypeSafe Jev, OMP's JUDGE role, extractive compaction, community implementations and applicability to Stead.
- [Question-directed reads](./2026-09-23-question-directed-read/index.md) - Issue #849: Apple LensVLM, interchangeable local and hosted reader models, and explicitly scoped read-only investigation.
- [Permission classifier cascade](./2026-09-24-permission-classifier-cascade/index.md) - Live Jev experiments across ten Stead application families, plus Claude Code, Codex Guardian and eve permission-classifier comparisons for #778.
- [Process-level confinement for the Machine daemon](./2026-11-18-daemon-process-confinement.md) - Compares Landlock, seccomp, bubblewrap/user namespaces, Seatbelt and proxy-enforced egress, including Docker/AppArmor failure modes and agent harness prior art.
- [Semantic find and JUDGE](./2026-09-24-semantic-find-judge/index.md) - OMP's semantic find cascade and jegrep, with failure, coverage and benchmark limits.
- [web_search objective spike](./2026-10-26-web-search-objective-spike/index.md) - Query and objective lengths written by three models for a drafted `web_search` tool, and the measured effect of DeepSeek Search's `ori_question`.
