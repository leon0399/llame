/* Stored context-item fixtures shared by the context-part validator tests and the history loader tests. Not imported by production code. */

export const instructionsItem = {
  type: "data-context" as const,
  data: {
    v: 1 as const,
    producer: "instructions" as const,
    form: "notice" as const,
    runId: "a5dc235e-1de8-4aad-84d8-e0e247b6a135",
    payload: {
      files: [
        {
          path: "/home/u/repo/apps/api/AGENTS.md",
          canonicalPath: "/home/u/repo/AGENTS.md",
          truncated: true,
        },
      ],
      denied: ["/srv/AGENTS.md"],
    },
    text: '<system-reminder producer="instructions" form="notice">loaded</system-reminder>',
  },
};

export const switchPart = {
  type: "data-context" as const,
  data: {
    v: 1 as const,
    producer: "effective-context-change" as const,
    form: "notice" as const,
    runId: "a5dc235e-1de8-4aad-84d8-e0e247b6a135",
    payload: {
      cause: "model" as const,
      fromModelId: "system:openai:model-a",
      toModelId: "custom:anthropic:model-b",
    },
    text: '<system-reminder producer="effective-context-change" form="notice">model changed</system-reminder>',
  },
};

export const failoverPart = {
  type: "data-context" as const,
  data: {
    v: 1 as const,
    producer: "effective-context-change" as const,
    form: "notice" as const,
    runId: "a5dc235e-1de8-4aad-84d8-e0e247b6a135",
    payload: {
      cause: "failover" as const,
      fromModelId: "system:openai:model-a",
      toModelId: "custom:anthropic:model-b",
      failureClass: "overloaded" as const,
    },
    text: '<system-reminder producer="effective-context-change" form="notice">model failed over</system-reminder>',
  },
};

export const promptImportsItem = {
  type: "data-context" as const,
  data: {
    v: 1 as const,
    producer: "prompt-imports" as const,
    form: "notice" as const,
    runId: "a5dc235e-1de8-4aad-84d8-e0e247b6a135",
    payload: {
      imports: [
        {
          locator: "docs/GUIDE.md",
          resolved: "/home/u/repo/docs/GUIDE.md",
          outcome: "imported" as const,
        },
        {
          locator: "~/long.md",
          outcome: "imported" as const,
          truncated: true,
        },
        { locator: "/srv/secret.md", outcome: "denied" as const },
        { locator: "missing.md", outcome: "failed" as const },
      ],
      omitted: ["extra.md"],
    },
  },
};

/** The same item with one nested value replaced, so each rejection differs
 *  from a valid part in exactly one way. */
export const withPayload = <Item extends { data: object }>(
  item: Item,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- test fixture: each case deliberately hands the parser a malformed payload it must reject, so there is no valid domain type to accept here.
  payload: unknown,
) => ({
  ...item,
  data: { ...item.data, payload },
});
