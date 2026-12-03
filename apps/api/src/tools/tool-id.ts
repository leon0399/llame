export const TOOL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

export function isToolId(value: unknown): value is string {
  return typeof value === 'string' && TOOL_ID_PATTERN.test(value);
}

export function asciiCaseFoldToolId(id: string): string {
  return id.replaceAll(/[A-Z]/gu, (character) => character.toLowerCase());
}

/** Marks an exclusion rule: a fully denied MCP id or namespace. */
export const EXCLUDED_TOOL_RULE_PREFIX = '!';

/** Marks an inclusion rule that admits operator-sourced MCP candidates only. */
export const OPERATOR_ONLY_TOOL_RULE_PREFIX = 'operator:';

/**
 * Match one exact tool id against the derived offered-tool rules. A terminal
 * `*` compares its literal prefix against the candidate id. A rule that starts
 * with `!` excludes what it matches and outranks every inclusion, so a fully
 * denied MCP id is hidden under an offered namespace. A rule that starts with
 * `operator:` includes only operator-sourced candidates, so a Workspace server
 * cannot borrow a namespace the operator configured. This is the one place
 * either marker applies.
 */
export function matchesAllowedToolId(
  toolId: string,
  allowedRules: ReadonlyArray<string>,
  workspaceSourced: boolean,
): boolean {
  const matches = (rule: string) =>
    rule.endsWith('*') ? toolId.startsWith(rule.slice(0, -1)) : rule === toolId;

  const includes = (rule: string) => {
    if (!rule.startsWith(OPERATOR_ONLY_TOOL_RULE_PREFIX)) return matches(rule);

    return (
      !workspaceSourced &&
      matches(rule.slice(OPERATOR_ONLY_TOOL_RULE_PREFIX.length))
    );
  };

  return (
    allowedRules.some(
      (rule) => !rule.startsWith(EXCLUDED_TOOL_RULE_PREFIX) && includes(rule),
    ) &&
    !allowedRules.some(
      (rule) =>
        rule.startsWith(EXCLUDED_TOOL_RULE_PREFIX) &&
        matches(rule.slice(EXCLUDED_TOOL_RULE_PREFIX.length)),
    )
  );
}

/** Code-owned tool permissions are exact; wildcard rules belong to MCP ids. */
export function matchesCodeOwnedToolId(
  toolId: string,
  allowedRules: ReadonlyArray<string>,
): boolean {
  return allowedRules.includes(toolId);
}
