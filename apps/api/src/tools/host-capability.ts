import { type Tool } from './types';

const hostCapabilityTools = new WeakSet<object>();

/**
 * Marks one exact tool object as a host capability: code-owned execution
 * (native files, alpha host `bash`, `stop`, Workspace binding) that is offered
 * under `tools.nativeExecutorId`, not only because it is read-only. The mark is
 * the object's identity, so a copy or a similarly classified tool never has it.
 */
export function hostCapabilityTool<TArgs>(tool: Tool<TArgs>): Tool<TArgs> {
  hostCapabilityTools.add(tool);

  return tool;
}

export function isHostCapabilityTool(tool: Tool): boolean {
  return hostCapabilityTools.has(tool);
}
