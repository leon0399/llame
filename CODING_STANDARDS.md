# Coding standards

The correct change is the smallest one that fully solves the current task.

## Priority

When two rules pull apart, the earlier one wins: **YAGNI > KISS > DRY > SOC**.
Ask each test before review.

| Rule                                                      | Test                                                 | Gate                                               |
| --------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------- |
| **YAGNI.** Every line serves a current requirement.       | Which issue or spec requirement needs this line?     | review, `pnpm lint:dead-code`                      |
| **KISS.** The simplest form that passes the gates.        | Would a senior engineer call this overcomplicated?   | Oxlint size and complexity limits                  |
| **DRY.** One authoritative source per fact, not per text. | If this fact changes, how many places change? (One.) | `pnpm lint:duplicates`, generators                 |
| **SOC.** Split by reason to change, not by size.          | Do these change for the same reason, together?       | `pnpm lint:boundaries` (module boundaries), review |

YAGNI outranks DRY: two blocks that look alike but encode different rules are
not duplication, and merging them couples what will diverge. KISS outranks SOC:
one deep module (a small interface over a large implementation) beats several
shallow ones, and over-splitting costs readers as much as tangling does.

## Scope

- Touch only files and behavior required by the task. Nearby debt is a note.
- Add no unrequested feature, option, fallback, or cleanup.
- Required tenant isolation, fail-closed authorization, durability, and
  transaction safety are part of every task.
- Match local style and boundaries. Do not extend a known violation or launch an
  unrelated cleanup.
- Delete prohibited speculative structure when the task already touches it and
  removal stays in scope; elsewhere, report it without expanding the diff.
- State assumptions before coding. If a simpler requirement preserves the
  outcome and deletes substantial complexity, propose it first.
- Regression risk follows lines touched. Prefer an isolated unit over threading
  a new path through shared code when both satisfy the task.

## Structure

- Reuse repository code, then platform/standard library, then installed
  dependencies. Add a dependency only when those fail.
- Duplicate twice. Extract at the third real occurrence only when callers change
  together and the extraction is smaller.
- Inline single-use helpers unless they name a real responsibility boundary.
- Prefer plain data and functions. Use a class for coupled state and behavior;
  use an interface for multiple implementations or a real external/test seam.
- Choose data shapes that make edge cases ordinary; do not add guards to
  compensate for a shape the task can simplify.
- Prefer composition to inheritance and one traceable path over pass-through
  layers.
- Inheritance deeper than one level is prohibited.
- Remove imports, parameters, functions, and flags orphaned by the change.
  Leave pre-existing dead code outside scope.
- Add no compatibility shim when nothing uses the old path.
- Add no constructor, option, or branch only so a test can bypass production
  behavior. Exercise the path a real caller uses.

Prohibited without a present need: one-implementation interfaces; factories,
registries, or plugin systems over a fixed set; single-caller config objects,
generics, or optional parameters; unused extension points; retries, caches,
metrics, logs, and feature flags.

## Complexity trip-wires

| Signal                      | Threshold |
| --------------------------- | --------: |
| Branching function length   | >40 lines |
| Parameters                  |        >4 |
| Nesting                     |        >3 |
| Hops to trace behavior      |        >4 |
| New files in a small change |        >2 |

These diagnose design. Do not split mechanically, raise thresholds, or hide
violations. Straight-line orchestration may remain long when extraction would
obscure order. If a direct implementation is several times shorter, replace the
larger one.

Complexity beyond rule-of-three extraction needs at least two current facts:
three callers change together; duplication caused a bug; an external boundary
exists; profiling proves a hot path; or tests need an otherwise unavailable
seam. Add only enough structure to resolve that evidence.

## Failure behavior and comments

- Handle real states; assert impossible ones.
- Preserve validation, security, accessibility, and data-loss prevention.
- Comments explain non-obvious reasons, not visible code.
- Prefer deletion. A feature should be as easy to remove as to add.

## Proof

Before coding, define a checkable outcome: failing test, reproducer, or command.
Test observable behavior at a real seam. A bug fix includes a test that fails
without it. Break the implementation when a test may be tautological; if the
test stays green, rewrite or delete it.

Reject the change if a [priority](#priority) test fails, if a new layer, file,
option, or dependency can be removed, if the main path is hard to trace, if no
evidence shows existing behavior still works, or if it touches unrelated code.

Exceptions belong in the PR evidence. A new rule must replace or delete an old
one.
