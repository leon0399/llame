# Code quality gates

Every enforced ceiling is owned by its producing command. Missing reports,
parse failures, and threshold violations fail closed. CRAP warns when Istanbul cannot
map a function unambiguously; ten API functions currently report that visible
`N/A` debt.

| Metric                      |                      Target | Owner                           |
| --------------------------- | --------------------------: | ------------------------------- |
| Cyclomatic complexity       |                       `<25` | Oxlint modified variant         |
| Cognitive complexity        |                      `<=25` | SonarJS through Oxlint          |
| Halstead difficulty         |                       `<90` | `scripts/quality-metrics.mjs`   |
| Lines per file              |                      `<800` | Oxlint uses stricter 500        |
| Line coverage               |                     `>=85%` | Vitest V8 thresholds            |
| CRAP                        | goal `<=25`; ceiling `<=42` | `@barney-media/crap-typescript` |
| Changed-line mutation score |                     `>=80%` | Pull-request mutation gate      |
| Mutation score (MSI)        |                  trend only | Stryker scheduled/manual runs   |
| Dead code                   |                         `0` | Knip                            |
| Module boundary violations  |                         `0` | dependency-cruiser              |
| Duplication                 |                    `<0.25%` | jscpd                           |
| `any` / unparsed `unknown`  |                         `0` | Oxlint and anti-slop            |

Halstead and duplication cover product source and exclude tests, stories,
generated clients, migrations, support, and vendored code. Oxlint also checks
tests, stories, and E2E; only their size limits are relaxed. Coverage and CRAP
cover API, web, config-interpolation and runtime-safety, including unimported product files.
Storybook gates UI behavior until browser coverage is available.

| Workspace            |   Lines | Statements |
| -------------------- | ------: | ---------: |
| API                  | `>=90%` |    `>=88%` |
| Web                  | `>=88%` |    `>=86%` |
| Config interpolation | `>=96%` |    `>=93%` |
| Runtime safety       | `>=90%` |    `>=88%` |

Coverage commands regenerate Istanbul data and run function-level CRAP over the
same paths. API currently peaks at CRAP 42 with seven functions above 25. Web
and config interpolation are below 25; the coverage scripts enforce 42 until the
shared ceiling can move down. Stryker covers API, config interpolation and
runtime safety through package-owned tasks. PR and master checks mutate the
lines the diff changed and require 80% of the mutants on them to be detected;
a diff with no mutable line runs nothing. A manual full run reports
global MSI without a level gate; see [testing.md](testing.md).

```bash
pnpm lint
pnpm lint:code
pnpm lint:markdown
pnpm lint:openapi
pnpm lint:boundaries
pnpm lint:dead-code
pnpm lint:duplicates
pnpm lint:complexity
pnpm test
pnpm test:scripts
pnpm test:coverage
pnpm test:mutation
```

Before deleting a Knip finding, search package scripts and path-based entrypoint
usage; import graphs cannot see those. Compiled-extension hints are expected for
CSS/MDX imports and are suppressed only in the consuming workspace.
