import { defineExtensionPoint } from '../features/extension-point';
import { contributionsTo } from '../features/registry';
import { isHostCapabilityTool } from './host-capability';
import {
  isToolId,
  matchesAllowedToolId,
  matchesCodeOwnedToolId,
} from './tool-id';
import {
  type InterruptFate,
  type Tool,
  type ToolContext,
  isToolClassification,
} from './types';
import { isRecord, isString } from '@workspace/runtime-safety';

/**
 * The fate of one call: the tool's own `interruptFate` when it declares one,
 * else by classification. A tool whose calls run on several executors decides
 * from the call's own target, never from its id.
 */
export function interruptFateOf(
  tool: Tool,
  // eslint-disable-next-line anti-slop/no-unknown-parameters -- the AI SDK validated these arguments against the tool declaration; a non-record falls back to an empty record, which no `interruptFate` resolves a target from.
  args: unknown,
  context: ToolContext,
): InterruptFate {
  if (tool.interruptFate !== undefined)
    return tool.interruptFate(isRecord(args) ? args : {}, context);

  return tool.classification === 'read_only' || tool.id.startsWith('mcp__')
    ? 'cancel'
    : 'finish';
}

type ToolRegistrationCandidate = Omit<Tool, 'classification'> & {
  readonly classification?: unknown;
};

function isClassifiedTool(
  candidate: ToolRegistrationCandidate,
): candidate is Tool {
  return isToolClassification(candidate.classification);
}

/**
 * Validate the tools, as the tool point does at install (fail loud, not at
 * call time — spec scenarios "Unclassified tool cannot register" / "Duplicate
 * tool id cannot register"). An unclassified tool is already unrepresentable
 * in the `Tool` type, but this guard also catches a value that bypassed the
 * type (a future dynamic source, e.g. an MCP-backed adapter per D2). The input
 * type permits the missing field this runtime boundary validates without
 * weakening the registered `Tool` type. Exported so `registry.test.ts`
 * tests this exact function rather than a hand-copy that could silently drift
 * from it.
 */
export function buildRegistry(
  tools: ReadonlyArray<ToolRegistrationCandidate>,
): ReadonlyMap<string, Tool> {
  const registry = new Map<string, Tool>();

  for (const tool of tools) {
    const id: unknown = tool.id;

    if (isString(id) && id.startsWith('mcp__')) {
      throw new Error(
        `Tool registration failed: id "${id}" uses the reserved mcp__ namespace.`,
      );
    }

    if (!isToolId(id)) {
      throw new Error(`Tool registration failed: invalid id "${String(id)}".`);
    }

    if (!isClassifiedTool(tool)) {
      throw new Error(
        `Tool registration failed: "${id}" has no classification (SPEC §13.5 requires one).`,
      );
    }

    if (registry.has(id)) {
      throw new Error(`Tool registration failed: duplicate id "${id}".`);
    }

    registry.set(id, tool);
  }

  return registry;
}

/**
 * Where features add tools. The tool runtime owns it, so a contributed tool
 * fails the install, not its first use, when it breaks the registration rules.
 */
export const TOOL_POINT = defineExtensionPoint<Tool>('tools', {
  validate: (tools) => void buildRegistry(tools),
});

/** Every installed tool, in the order the features list them. */
export function registeredTools(): ReadonlyArray<Tool> {
  return contributionsTo(TOOL_POINT);
}

export function registeredTool(id: string): Tool | undefined {
  return registeredTools().find((tool) => tool.id === id);
}

/**
 * The `read` tool that system reads (instruction files, skills, Git state)
 * run through, under the same permission rules as the model's own read. An
 * installation without it has no system reads, so its absence is an
 * installation error.
 */
export function systemReadTool(): Tool {
  const tool = registeredTool('read');

  if (tool === undefined) throw new Error('The read tool is not registered.');

  return tool;
}

let registryStore: Map<string, Tool> | undefined;

function liveRegistry(): Map<string, Tool> {
  registryStore ??= new Map(registeredTools().map((tool) => [tool.id, tool]));

  return registryStore;
}

/** The id-keyed view of the installed features' tools, built on first use
 * because the features install at the process entry, after this module loads.
 * Read-only to production code by design (design D2): the registered toolset
 * is fixed in-code, not runtime-mutable. `Map<string, Tool>` is assignable to
 * `ReadonlyMap<string, Tool>` without a cast. */
export function toolRegistry(): ReadonlyMap<string, Tool> {
  return liveRegistry();
}

/**
 * Test-only mutation seam for `toolRegistry()`. Production code must never
 * call this — the exported registry stays read-only to keep that boundary
 * explicit and enforced by the type system; only integration tests that
 * need a throwaway tool for one scenario reach for it. Never widen
 * `toolRegistry()` itself to `Map<string, Tool>` to avoid this seam.
 */
export function registerTestOnlyTool(tool: Tool): void {
  liveRegistry().set(tool.id, tool);
}

/** Companion to {@link registerTestOnlyTool}; test-only. */
export function unregisterTestOnlyTool(id: string): void {
  liveRegistry().delete(id);
}

/** Every registered tool id — instance-config boot validation reads this. */
export function getRegisteredToolIds(): ReadonlyArray<string> {
  return [...toolRegistry().keys()];
}

/** Operator allowlist intersected with source-safe executors. Code-owned tools
 * retain the read-only or exact native host-capability gate; MCP ids use the
 * `unverified` classification and remain allowlist-gated. */
export function resolveAdvertisedTools(
  allowed: ReadonlySet<string> | ReadonlyArray<string>,
  candidates: Iterable<Tool> = toolRegistry().values(),
): Array<Tool> {
  const allowedRules = Array.isArray(allowed) ? allowed : [...allowed];

  return [...candidates].filter((tool) => {
    const mcp = tool.id.startsWith('mcp__');

    const sourceEligible = mcp
      ? tool.classification === 'unverified'
      : tool.classification === 'read_only' || isHostCapabilityTool(tool);

    return (
      sourceEligible &&
      (mcp
        ? // A bare Tool carries no source, so treat it as Workspace-sourced.
          matchesAllowedToolId(tool.id, allowedRules, true)
        : matchesCodeOwnedToolId(tool.id, allowedRules))
    );
  });
}
