import { type ChatWorkspace } from '../../chats/workspace-binding';

/** Each attempt verifies the Workspace inherited from the frozen Chat state. */
export function workspacePinAvailable(
  workspace: ChatWorkspace,
  checkedRoot: string | undefined,
): boolean {
  return (
    workspace.pin === 'workspace-write' &&
    workspace.root !== null &&
    checkedRoot === workspace.root
  );
}
