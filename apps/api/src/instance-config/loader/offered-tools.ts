import { InstanceConfigError } from '@workspace/config-interpolation';
import { createMcpToolId, parseMcpToolId } from '@workspace/mcp-workspace';
import { isRecord } from '@workspace/runtime-safety';
import { getRegisteredToolIds } from '../../tools/registry';
import {
  EXCLUDED_TOOL_RULE_PREFIX,
  OPERATOR_ONLY_TOOL_RULE_PREFIX,
} from '../../tools/tool-id';
import type { ToolPermissionMap } from '../../tools/permissions/types';
import type { RawInstanceConfig, SteadConfig } from '../stead-config';
import { NATIVE_TOOL_IDS } from './machines';
import { readLeaf } from './primitives';

/** The resolved `tools` section with its derived `allowed` list added. */
export function withOfferedTools(
  raw: RawInstanceConfig | undefined,
  tools: Omit<SteadConfig['tools'], 'allowed'>,
  {
    mcpServers,
    webSearch,
    machines,
    knowledge,
  }: Pick<SteadConfig, 'mcpServers' | 'webSearch' | 'machines' | 'knowledge'>,
): SteadConfig['tools'] {
  return {
    ...tools,
    allowed: deriveOfferedTools({
      raw,
      permissions: tools.permissions,
      mcpServerNames: Object.keys(mcpServers),
      webSearchConfigured: webSearch !== undefined,
      knowledgeRootConfigured: knowledge.root !== undefined,
      defaultMachineConfigured: machines?.default !== undefined,
    }),
  };
}

type OfferedToolsInput = {
  readonly raw: RawInstanceConfig | undefined;
  /** The resolved map: `false` entries are already gone. */
  readonly permissions: ToolPermissionMap;
  readonly mcpServerNames: ReadonlyArray<string>;
  readonly webSearchConfigured: boolean;
  readonly knowledgeRootConfigured: boolean;
  readonly defaultMachineConfigured: boolean;
};

/**
 * Derive the resolved `tools.allowed` list: every registered tool whose
 * prerequisite is configured, `mcp__<server>__*` for each configured MCP
 * server as an `operator:` rule that admits operator-sourced candidates only,
 * each MCP id or namespace the operator keys in `tools.permissions` (how a
 * Workspace-declared server is opted in), minus every fully denied
 * tool. A fully denied MCP id stays in the list as an exclusion rule, because
 * its server's tools are only known after discovery.
 */
export function deriveOfferedTools(
  input: OfferedToolsInput,
): ReadonlyArray<string> {
  const denied = collectFullyDeniedToolIds(input);

  const codeOwned = getRegisteredToolIds().filter(
    (id) =>
      !denied.has(id) &&
      (input.webSearchConfigured || id !== 'web_search') &&
      (input.knowledgeRootConfigured || id !== 'knowledge_search') &&
      (input.defaultMachineConfigured || !Object.hasOwn(NATIVE_TOOL_IDS, id)),
  );

  const namespaces = input.mcpServerNames.map((name) => `mcp__${name}__*`);

  const keyed = Object.keys(input.permissions).filter((key) =>
    key.startsWith('mcp__'),
  );

  const mcp = [...namespaces, ...keyed];

  for (const id of mcp) assertValidMcpRule(id);

  return [
    ...codeOwned,
    ...namespaces
      .filter((id) => !denied.has(id))
      .map((id) => `${OPERATOR_ONLY_TOOL_RULE_PREFIX}${id}`),
    ...keyed.filter((id) => !denied.has(id)),
    ...[...denied].flatMap((id) =>
      id.startsWith('mcp__') ? [`${EXCLUDED_TOOL_RULE_PREFIX}${id}`] : [],
    ),
  ];
}

/** A raw `false` group, or a resolved group with a whole-tool reject. */
function collectFullyDeniedToolIds({
  raw,
  permissions,
}: OfferedToolsInput): ReadonlySet<string> {
  const denied = new Set<string>();
  const { raw: rawPermissions } = readLeaf(raw, 'tools', 'permissions');

  if (isRecord(rawPermissions)) {
    for (const [id, group] of Object.entries(rawPermissions)) {
      if (group === false) denied.add(id);
    }
  }

  for (const [id, group] of Object.entries(permissions)) {
    if (group.reject === true) denied.add(id);
  }

  return denied;
}

function assertValidMcpRule(id: string): void {
  if (id.endsWith('*')) {
    const match = /^mcp__([A-Za-z0-9_-]+)__\*$/u.exec(id);

    if (match === null || !createMcpToolId(match[1], 'x').success) {
      throw new InstanceConfigError(
        `tools.permissions: invalid MCP namespace wildcard "${id}"`,
      );
    }

    return;
  }

  if (!parseMcpToolId(id).success) {
    throw new InstanceConfigError(
      `tools.permissions: invalid MCP tool id "${id}"`,
    );
  }
}
