import type { Feature } from './feature';
import type { Tool } from '../tools/types';

const RESERVED_TOOL_PREFIX = 'mcp__';

let installedTools: ReadonlyArray<Tool> | undefined;
let installedById: ReadonlyMap<string, Tool> | undefined;

/**
 * Installs the built-in features once, before Nest initializes: validates
 * duplicate feature ids, duplicate tool ids, and reserved names, then freezes.
 * The accessors read what this stored, never an import-time constant, so a
 * module that tool code imports can call them without a load-order cycle.
 */
export function installFeatures(features: ReadonlyArray<Feature>): void {
  if (installedTools !== undefined) {
    throw new Error('Features are already installed; install them once.');
  }

  const featureIds = new Set<string>();
  const tools = new Map<string, Tool>();

  for (const feature of features) {
    if (featureIds.has(feature.id)) {
      throw new Error(`Feature install failed: duplicate id "${feature.id}".`);
    }

    featureIds.add(feature.id);

    for (const tool of feature.tools ?? []) {
      if (tool.id.startsWith(RESERVED_TOOL_PREFIX)) {
        throw new Error(
          `Feature install failed: tool "${tool.id}" of "${feature.id}" uses the reserved ${RESERVED_TOOL_PREFIX} namespace.`,
        );
      }

      if (tools.has(tool.id)) {
        throw new Error(
          `Feature install failed: duplicate tool id "${tool.id}" in "${feature.id}".`,
        );
      }

      tools.set(tool.id, tool);
    }
  }

  installedById = tools;
  installedTools = Object.freeze([...tools.values()]);
}

function requireInstalled(): ReadonlyArray<Tool> {
  if (installedTools === undefined) {
    throw new Error(
      'Features are not installed: call installFeatures(BUILT_IN_FEATURES) at the process entry before using the tool registry.',
    );
  }

  return installedTools;
}

/** Every installed built-in tool, in the order the features list them. */
export function registeredTools(): ReadonlyArray<Tool> {
  return requireInstalled();
}

export function registeredTool(id: string): Tool | undefined {
  requireInstalled();

  return installedById?.get(id);
}
