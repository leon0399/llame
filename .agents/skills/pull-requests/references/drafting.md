# Writing the pull request body

Write the body to a file (`/tmp/pr-<branch>.md`) from
[`.github/pull_request_template.md`](../../../../.github/pull_request_template.md):
fill every section from the diff, delete the sections and checklist items that
do not apply, verify each remaining item before ticking it, and delete the
template's comment blocks. Rewrite a published body with
`gh pr edit <N> --body-file /tmp/pr-<branch>.md`, and rewrite it again when a
later push changes what it says: shape, evidence, size, or decisions.

Skip preambles and keep prose brief. Use the terms of
[GLOSSARY.md](../../../../GLOSSARY.md).

## Summary

Open with the concern in 1–3 sentences: what and why. Then pick the smallest
view that makes the key point clear. The names and paths in the examples
below are illustrative.

**Pseudocode** shows logic or an algorithm:

```text
on(send)
  if the Chat has a live Run
    store the message as a pending item
    return
  start a Run
```

**A call tree** shows runtime control flow:

```text
sendMessage
  admitRun
    persistMessage
    enqueueRun
  streamRunEvents
```

**A component tree** shows UI structure, including the state and module
boundaries that matter:

```text
<ChatPage> (apps/web/src/app/chat/page.tsx)
  useRunEvents()
  <Composer>
    <SendButton> (packages/ui)
```

**A shallow file tree** shows file responsibility or a broad refactor:

```text
src/
├── runs/        # owns the Run lifecycle
├── tools/       # declares the tool catalog
└── transport/   # streams Run events
```

**Mermaid** shows component interaction, control flow, or data flow:

```mermaid
sequenceDiagram
    participant Owner
    participant Web
    participant API
    participant Worker
    Owner->>Web: send message
    Web->>API: enqueue Run
    API->>Worker: claim Run
    Worker-->>Web: stream Run events
```

**A table** shows numbers to compare. Report both sides and the delta, and
name the machine and base commit:

| Suite           | Before | After |     Δ |
| --------------- | -----: | ----: | ----: |
| api integration |  212 s | 148 s | −30 % |

**A `diff`** shows what changes when the surrounding shape already exists.
Match the diff shape to the topic.

A component change:

```diff
 <ChatPage>
   useRunEvents()
   <Composer>
+    <PermissionModePicker />
   <MessageList>
+    <PendingItemRow />
```

A file-layout change:

```diff
 src/
 ├── runs/
+│   └── admission.ts     # decides single-flight
 ├── tools/
-└── transport.ts
+└── transport/
+    ├── http.ts
+    └── stream.ts
```

A call-tree change:

```diff
 sendMessage
   admitRun
     persistMessage
+    expandPromptImports
     enqueueRun
-  streamRunEvents
+  replayRunEvents
+    readFromSequence
```

A state or control-flow change:

```diff
 on(send)
-  start a Run
+  if the Chat has a live Run
+    store the message as a pending item
+    return
+  start a Run
```

**The whole block** shows a shape that is mostly new, a shape whose omitted
context would hide ownership or order, or a target the reviewer will copy:

```ts
function isTerminal(status: RunStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}
```

### Guidance

Place each visual beside the short text it supports. Keep only the calls,
files, props, states, and boundaries the reviewer needs to judge this PR.
Most bodies use one view and some use several; a one-line fix uses none. Give
each fact one form: a visual or a list.

Keep fences at the top level of the body: a fence nested in a list item
renders unreliably. Check Mermaid syntax before publishing
(`npx -y -p @mermaid-js/mermaid-cli@11 mmdc -i x.mmd -o x.svg`).

## Evidence

Concrete proof that the change works, as a before and an after.

- **Screenshots** rank first for a visual change, when the environment can
  take them.
- **Execution** ranks next: the same test or command on the parent and on this
  head. Name the exact test that failed and now passes, and quote the lines of
  output that show it.
- A change that preserves behavior shows the same check green on both sides.

**Commands run** lists only what ran, with results. Say what was left to CI.

## Merge danger

**Door** says whether the merge can be walked back. A two-way door reverts
cheaply. A one-way door does not: an applied migration, a stored or wire
format, a public API contract, an auth or tenancy rule, or a change that
discards data. Add a sentence when the door is one-way or the reason is not
obvious.

**Blast radius** names, in a word or two, what breaks if the PR is wrong:
`docs`, `composer layout`, `every Run`, `tenant isolation`. Consider every
consumer, then list the ramifications worth a reviewer's attention below it.

A data, auth, or tenancy change states its threats here.

## Decisions to review

List rejected alternatives and accepted limits, so a reviewer can challenge
them without reconstructing them. Review bots read this section and record its
limits as intentional.

## Voice

- Answer first, each fact once, no filler; follow the repository's prose
  rules.
- The body describes the change. Keep the agent, model, and tool that wrote it
  out of it, and leave out a "Test plan" section: Evidence carries the proof.

## Credits

The Summary views, the Evidence ranking, and Merge danger are adapted from the
MIT-licensed [`pr` skill](https://github.com/mattpocock/skills/blob/main/skills/engineering/pr/SKILL.md)
by Matt Pocock. Its Summary views come from Dex Horthy's
[`show-me`](https://github.com/humanlayer/skills/blob/main/plugins/show-me/skills/show-me/SKILL.md)
skill.
