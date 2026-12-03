import { BUILT_IN_DEFAULTS } from '../stead-config-defaults';
import { InstanceConfigError } from '@workspace/config-interpolation';
import { getRegisteredToolIds } from '../../tools/registry';
import {
  type PermissionClause,
  type PermissionGroup,
  type PermissionMatcher,
  type ToolPermissionMap,
} from '../../tools/permissions/types';
import { DEFAULT_PERMISSION_MODE } from '../../tools/permissions/permission-mode';
import { createMcpToolId, parseMcpToolId } from '@workspace/mcp-workspace';
import {
  isRecord,
  isString,
  type UnknownRecord,
} from '@workspace/runtime-safety';
import { isStringArray, resolveInterpolatedString } from './primitives';
import {
  PERMISSION_MODES,
  type PermissionMode,
} from '../../db/schema/permission-mode';

/** Validate ONE `tools.allowed` entry — a wildcard MCP namespace, an exact
 * MCP tool id, or a code-owned id — against the registered tools. Throws on
 * the first invalid id. */
function assertValidAllowlistId(
  id: string,
  configPath: string,
  registered: ReadonlySet<string>,
): void {
  if (id === 'conversation_read') {
    throw new InstanceConfigError(
      `${configPath}: "conversation_read" was retired; use "read" with chat:// locators instead`,
    );
  }

  if (id.includes('*')) {
    const match = /^mcp__([A-Za-z0-9_-]+)__\*$/u.exec(id);

    if (match === null || !createMcpToolId(match[1], 'x').success) {
      throw new InstanceConfigError(
        `${configPath}: invalid MCP namespace wildcard "${id}"`,
      );
    }

    return;
  }

  if (id.startsWith('mcp__')) {
    const parsed = parseMcpToolId(id);

    if (!parsed.success) {
      throw new InstanceConfigError(
        `${configPath}: invalid MCP tool id "${id}"`,
      );
    }

    return;
  }

  if (!registered.has(id)) {
    throw new InstanceConfigError(
      `${configPath}: unknown tool id "${id}" (not registered)`,
    );
  }
}

/**
 * Resolve `tools.allowed`: absent → empty (fail closed, no tools). The
 * schema already guarantees an array of non-empty strings when present;
 * `isStringArray` re-checks it at runtime rather than trust that guarantee
 * silently. Code-owned ids remain strict against the registry; exact MCP ids
 * use the mcp-tool-id-v1 parser and namespace permissions use the single
 * canonical `mcp__<server>__*` form. Neither depends on configured servers or
 * discovery succeeding during boot.
 */
export function resolveToolAllowlist(opts: {
  configPath: string;
  present: boolean;
  raw: unknown;
}): ReadonlyArray<string> {
  const { configPath, present, raw } = opts;

  if (!present) {
    return BUILT_IN_DEFAULTS.tools.allowed;
  }

  if (!isStringArray(raw)) {
    throw new InstanceConfigError(`${configPath}: must be an array of strings`);
  }

  const registered = new Set(getRegisteredToolIds());

  for (const id of raw) {
    assertValidAllowlistId(id, configPath, registered);
  }

  return raw;
}

export function resolvePermissionModes(opts: {
  configPath: string;
  present: boolean;
  raw: unknown;
}): ReadonlyArray<PermissionMode> {
  const { configPath, present, raw } = opts;

  if (!present) {
    return BUILT_IN_DEFAULTS.tools.permissionModes;
  }

  if (!isStringArray(raw)) {
    throw new InstanceConfigError(`${configPath}: must be an array of strings`);
  }

  if (raw.length === 0) {
    throw new InstanceConfigError(`${configPath}: must not be empty`);
  }

  const modes: Array<PermissionMode> = [];
  const seen = new Set<string>();

  for (const mode of raw) {
    const known = PERMISSION_MODES.find((candidate) => candidate === mode);

    if (known === undefined) {
      throw new InstanceConfigError(
        `${configPath}: unknown permission mode "${mode}"`,
      );
    }

    if (seen.has(known)) {
      throw new InstanceConfigError(
        `${configPath}: duplicate permission mode "${mode}"`,
      );
    }

    seen.add(known);
    modes.push(known);
  }

  if (!seen.has(DEFAULT_PERMISSION_MODE)) {
    throw new InstanceConfigError(
      `${configPath}: must include "${DEFAULT_PERMISSION_MODE}"`,
    );
  }

  return modes;
}

/** Resolve the operator map: clause/interpolation-checked, still-uncompiled.
 *  Keys are exact tool identities matched at call time; an unknown or
 *  no-longer-configured key (for example after an MCP server change) is
 *  accepted and simply never matches, so it cannot fail startup. There is no
 *  built-in policy: an omitted map is empty, so every call is rejected until
 *  the operator supplies rules. A supplied map replaces the (empty) default
 *  wholesale. */
export function resolveToolPermissions(opts: {
  configPath: string;
  present: boolean;
  raw: unknown;
  env: NodeJS.ProcessEnv;
}): ToolPermissionMap {
  const { configPath, present, raw, env } = opts;

  if (!present) return BUILT_IN_DEFAULTS.tools.permissions;

  if (!isRecord(raw)) {
    throw new InstanceConfigError(`${configPath}: must be an object`);
  }

  const resolved: Record<string, PermissionGroup> = {};

  for (const [toolId, group] of Object.entries(raw)) {
    resolved[toolId] = resolvePermissionGroup(
      `${configPath}.${toolId}`,
      group,
      env,
    );
  }

  return resolved;
}

function resolvePermissionGroup(
  path: string,
  raw: unknown,
  env: NodeJS.ProcessEnv,
): PermissionGroup {
  if (!isRecord(raw)) {
    throw new InstanceConfigError(`${path}: must be an object`);
  }

  const allow = Object.hasOwn(raw, 'allow')
    ? resolvePermissionMatcher(`${path}.allow`, raw['allow'], env, 'allow')
    : undefined;

  const reject = Object.hasOwn(raw, 'reject')
    ? resolvePermissionMatcher(`${path}.reject`, raw['reject'], env, 'reject')
    : undefined;

  const group: MutablePermissionGroup = {};

  if (allow !== undefined) group.allow = allow;

  if (reject !== undefined) group.reject = reject;

  return group;
}

interface MutablePermissionGroup {
  allow?: PermissionMatcher;
  reject?: PermissionMatcher;
}

function resolvePermissionMatcher(
  path: string,
  // eslint-disable-next-line anti-slop/no-unknown-parameters -- raw JSONC leaf: the closed schema already constrained it to `true` or an array, and this function re-checks both before any use.
  raw: unknown,
  env: NodeJS.ProcessEnv,
  list: 'allow' | 'reject',
): PermissionMatcher {
  if (raw === true) return true;

  if (!Array.isArray(raw)) {
    throw new InstanceConfigError(
      `${path}: must be true or an array of clauses`,
    );
  }

  return raw.map((clause, index) =>
    resolvePermissionClause(`${path}[${index}]`, clause, env, list),
  );
}

interface ResolvedClauseMatcher {
  readonly kind: 'literal' | 'regex';
  readonly pattern: string;
}

function resolvePermissionClause(
  path: string,
  raw: unknown,
  env: NodeJS.ProcessEnv,
  list: 'allow' | 'reject',
): PermissionClause {
  if (!isRecord(raw)) {
    throw new InstanceConfigError(`${path}: must be an object`);
  }

  return resolveClauseTarget(
    path,
    raw,
    list,
    resolveClauseMatcher(path, raw, env),
  );
}

function resolveClauseMatcher(
  path: string,
  raw: UnknownRecord,
  env: NodeJS.ProcessEnv,
): ResolvedClauseMatcher {
  const literal = raw['literal'];
  const regex = raw['regex'];
  const hasLiteral = isString(literal);
  const hasRegex = isString(regex);

  if (hasLiteral === hasRegex) {
    throw new InstanceConfigError(
      `${path}: must set exactly one of literal or regex`,
    );
  }

  const kind = hasLiteral ? 'literal' : 'regex';
  const rawPattern = hasLiteral ? literal : regex;

  if (!isString(rawPattern)) {
    throw new InstanceConfigError(`${path}: matcher must be a string`);
  }

  const pattern = resolveInterpolatedString(rawPattern, `${path}.${kind}`, env);

  if (pattern.length === 0) {
    throw new InstanceConfigError(`${path}.${kind}: must not be empty`);
  }

  return { kind, pattern };
}

function resolveClauseTarget(
  path: string,
  raw: UnknownRecord,
  list: 'allow' | 'reject',
  matcher: ResolvedClauseMatcher,
): PermissionClause {
  const field = raw['field'];
  const allFields = raw['allFields'];

  if (allFields !== undefined && allFields !== true) {
    throw new InstanceConfigError(`${path}: allFields must be true when set`);
  }

  if (allFields === true) {
    if (list === 'allow') {
      throw new InstanceConfigError(
        `${path}: allFields is valid only for reject`,
      );
    }

    return matcher.kind === 'literal'
      ? { allFields: true, literal: matcher.pattern }
      : { allFields: true, regex: matcher.pattern };
  }

  if (!isString(field) || field.length === 0) {
    throw new InstanceConfigError(
      `${path}: must target exactly one non-empty field or allFields`,
    );
  }

  return matcher.kind === 'literal'
    ? { field, literal: matcher.pattern }
    : { field, regex: matcher.pattern };
}
