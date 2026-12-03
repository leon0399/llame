export const TOOL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

export function isToolId(value: unknown): value is string {
  return typeof value === 'string' && TOOL_ID_PATTERN.test(value);
}

export function asciiCaseFoldToolId(id: string): string {
  return id.replaceAll(/[A-Z]/gu, (character) => character.toLowerCase());
}

/** Marks an exclusion rule: a fully denied MCP id or namespace. */
export const EXCLUDED_TOOL_RULE_PREFIX = '!';

/**
 * Match one exact tool id against the derived offered-tool rules. A terminal
 * `*` compares its literal prefix against the candidate id. A rule that starts
 * with `!` excludes what it matches and outranks every inclusion, so a fully
 * denied MCP id is hidden under an offered namespace. This is the one place
 * the exclusion applies.
 */
export function matchesAllowedToolId(
  toolId: string,
  allowedRules: ReadonlyArray<string>,
): boolean {
  const matches = (rule: string) =>
    rule.endsWith('*') ? toolId.startsWith(rule.slice(0, -1)) : rule === toolId;

  return (
    allowedRules.some(
      (rule) => !rule.startsWith(EXCLUDED_TOOL_RULE_PREFIX) && matches(rule),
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
