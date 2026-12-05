---
type: Research
title: What wins the Coding Agent Index v2.1?
description: Terminal tasks explain Copilot Fusion's aggregate lead, while fixed-model runs and component winners point to different harness experiments.
tags: [coding-agents, benchmarks, routing, verification]
status: stable
sources:
  - id: board
    resource: https://artificialanalysis.ai/agents/coding-agents
  - id: release
    resource: https://x.com/ArtificialAnlys/status/2128897423720202341
  - id: article
    resource: https://t.me/aihappens_news/742
---

# What wins the Coding Agent Index v2.1?

The [Telegram report][^article] gets the order and cost comparison right. Artificial Analysis measures an executable configuration: CLI, model or router, reasoning effort, and fallback settings. It does not award a score to a CLI in isolation.[^release][^board]

## Where the lead comes from

The index gives equal weight to FrontierCode-AA 2.0, SWE-Atlas-QnA and Terminal-Bench 4.1. [GitHub Copilot CLI](../harnesses/github-copilot-cli.md) 1.0.117 with Fusion Max scores 45.8%, 63.4%, and 71.2% respectively. Their mean is 60.14. Against [Antigravity CLI](../harnesses/antigravity-cli.md) with Neon Xhigh, Fusion gains 6.0 points on terminal tasks and 2.8 on repository changes, but loses 4.3 on codebase questions. The net lead is 1.50 index points before rounding. No paired uncertainty estimate accompanies this comparison.[^board]

[Claude Code](../harnesses/claude-code.md) with Fable 5.2 Xhigh and default fallback beats Fusion on FrontierCode, 49.2% to 45.8%. [Muse Code](../harnesses/muse-code.md) with Wonder Full Max leads the question-answering component at 68.8%, despite scoring 54.48 overall. [Devin Fusion CLI](../harnesses/devin-fusion-cli.md) scores 58.40 overall and 68.3% on questions. A team mostly asking questions about unfamiliar repositories should not select a system on the terminal result alone.[^board]

## What the token and price figures mean

Fusion averages $4.13 and 7.73 million tokens per task. Neon costs $6.86. The article's $12.61 and 15.89 million tokens belong to **Opus 5.5 Max**, not Fable. Fusion costs about 67% less than that Opus configuration. The evaluator counts 7.31 million cache tokens in Fusion's mean. These are accumulated model calls, not a 7.73-million-token context window or that many generated tokens. AA uses API prices with cache discounts, not the user's subscription bill.[^board]

Effort matters even without changing the product. Fable High scores 58.24 at $7.51, Xhigh scores 58.47 at $15.47, and Max scores 55.74 at $44.22. The observed points do not establish that more effort hurts in general. They do rule out buying Max on the assumption that it must be the best measured configuration.[^board]

## What could explain the result?

[Copilot Fusion](../harnesses/github-copilot-cli.md) can accept one model's work, escalate a draft after a quality check, or send it to a read-only critic. That gives it a way to spend extra inference on uncertain work without buying a second full attempt on every task. GitHub's separate production experiment on selective delegation provides evidence that avoiding unnecessary handoffs can reduce failures. Neither source identifies the route used on a particular terminal task.

[Devin Fusion](../harnesses/devin-fusion-cli.md) gives planning and review to a persistent lead and execution to a second model. It exchanges briefs rather than replaying entire transcripts. [Muse Code](../harnesses/muse-code.md) instead describes parallel workers and background review by default. Both are credible designs for repository questions. The index does not establish that either delegation policy beats a single reader with the same model and budget.

[Claude Code](../harnesses/claude-code.md) gives the editor fresh evidence by running a check after a change. That fits FrontierCode's repository tasks. [Antigravity CLI](../harnesses/antigravity-cli.md) exposes the command, output, error, and child identity as structured events. That makes its work easier to inspect from a host. Event visibility itself is not evidence that Neon solved more tasks.

## The fixed-model control and OMP

On GPT-6 Luna Max, Codex scores 25.89, Claude Code 22.22, Pi 21.21, and GitHub Copilot 21.11. Copilot's ordering reverses with the model held fixed. This is stronger evidence against a universal CLI ranking than a list of supported features. It still compares the products' defaults rather than isolating one tool or prompt.[^board]

None of the 69 configuration rows names OMP or oh-my-pi. The two Pi rows use GLM-5.3-Flash Max and GPT-6 Luna Max. Neither is evidence about [oh-my-pi](../harnesses/oh-my-pi.md), which remains Stead's primary reference for tool design. Absence from the roster is not a low score.[^board]

## What the public source lets us compare

The five references trace seven versioned checkouts. They answer different questions from the scores. GitHub's SDK identifies which send owns the reply, even when a child produces output. Anthropic's SDK keeps the control channel open when a child can wake the parent. Together these address two different mistakes: accepting the wrong reply and ending the correct Run too early.

Google's local SDK separates receiving steps from waiting for idle. The latter drains queued observations. Meta's SDK instead provides a useful recovery test: distinguish an unacknowledged client command, a queued turn, and work the host can prove it executed. Cognition publishes its launcher's signal handling, but observing the local child exit cannot establish that cloud work stopped. None of these client contracts establishes which model chose a tool on a benchmark task.

The CSV records the evaluator's reported CLI versions per component. The Fable and Copilot rows can be matched to public release tags. Devin's Fusion row spans two builds. The SDK revisions cited in the references identify inspected code, not necessarily the SDK or server build used by Artificial Analysis.

## A comparison worth running in Stead

Use one set of repository questions, patches with executable checks, and terminal repair tasks. Start with one model and Stead's current tools. Hold the model, repository revision, permissions and total budget fixed when comparing tool behavior with OMP. Grade the final tree or cited answer independently of the agent's claim that it finished.

Then compare direct execution with a conditional read-only critic. Give both arms the same budget and count all side calls. Record when the critic catches a real defect, when it rejects correct work, and when its advice causes a regression. Report cost per accepted result, elapsed time, and failures by task family. This tests a specific Fusion mechanism without building a general router or changing Stead's Run ownership.

## Evidence and limits

The [offline probe record](./2026-12-05-coding-agent-probes.json) gives the revisions, commands and observations for the two launchers and the Muse durability reader. These probes test specific client behavior, not task quality.

The [configuration snapshot](./2026-12-05-coding-agent-index.csv) projects the public leaderboard's embedded row records into CSV. It keeps row IDs, component rewards, mean cost, tokens, cache tokens and elapsed seconds. Scores are fractions in the file. Blank cells mean unavailable, not zero. The [announcement][^release] identifies the release behind the article. The live page may change. We inspected published results and product documentation, not private routing traces, and did not rerun the benchmarks.

[^board]: [Artificial Analysis, Coding Agents leaderboard and harness comparisons](https://artificialanalysis.ai/agents/coding-agents).

[^release]: [Artificial Analysis, Copilot Fusion v2.1 result announcement](https://x.com/ArtificialAnlys/status/2128897423720202341).

[^article]: [AI NEWS, report on the Copilot Fusion result](https://t.me/aihappens_news/742).
