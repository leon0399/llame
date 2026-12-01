import { posix } from 'node:path';

import { readFsStatResult } from '../machines/machine-results';
import {
  machineCallEnvelope,
  machineConnector,
  MACHINE_FILE_BUDGET_MS,
  machineBudgetMs,
} from './machine-call';
import { isCurrentDelivery } from './workspace-binding';
import { machineWorkspaceRoot } from './workspace-path';
import { type ToolContext, type ToolErrorResult } from './types';

export function workspacePinDenied(): ToolErrorResult {
  return {
    status: 'error',
    type: 'workspace_pin_denied',
    message:
      'The Workspace pin refuses this target or its scope could not be verified. The owner can remove the pin from an idle Session. Bash retains its native process authority.',
  };
}

function contains(root: string, path: string): boolean {
  if (!posix.isAbsolute(path) || path.includes('\0')) return false;
  const relative = posix.relative(root, path);

  return (
    relative !== '..' &&
    !relative.startsWith('../') &&
    !posix.isAbsolute(relative)
  );
}

/** Refuse projected targets before contacting a Machine. */
function projectedPinRoot(
  context: ToolContext,
  target: { readonly name: string; readonly path?: string },
): string | undefined {
  const pin = context.workspacePin;

  if (pin?.kind !== 'active' || context.workspacePinAvailable !== true)
    return undefined;

  const root =
    machineWorkspaceRoot(pin.root) ??
    (pin.root.startsWith('/')
      ? { name: pin.executorId, path: pin.root }
      : undefined);

  if (
    root === undefined ||
    root.name !== pin.executorId ||
    target.name !== pin.executorId ||
    target.path === undefined ||
    !contains(root.path, target.path)
  )
    return undefined;

  return root.path;
}

/** Additional ceiling, independent of permission mode. Dispatch keeps the projected target. */
export async function admitPinnedTarget(
  context: ToolContext,
  target: { readonly name: string; readonly path?: string },
): Promise<ToolErrorResult | undefined> {
  if (context.workspacePin == null) return undefined;

  const root = projectedPinRoot(context, target);

  if (root === undefined || target.path === undefined)
    return workspacePinDenied();

  const connector = machineConnector(context);

  if (connector === undefined || context.runId === undefined)
    return workspacePinDenied();

  if (!(await isCurrentDelivery(context, context.runId)))
    return workspacePinDenied();

  try {
    const stat = readFsStatResult(
      await connector.request(
        target.name,
        'fs.stat',
        {
          envelope: machineCallEnvelope(
            context,
            machineBudgetMs(context, MACHINE_FILE_BUDGET_MS),
          ),
          path: target.path,
        },
        { signal: context.abortSignal },
      ),
    );

    if (stat?.realPath === undefined || !contains(root, stat.realPath))
      return workspacePinDenied();
  } catch {
    // Probe failures carry no authority and must not disclose host paths.
    return workspacePinDenied();
  }

  if (!(await isCurrentDelivery(context, context.runId)))
    return workspacePinDenied();

  return undefined;
}
