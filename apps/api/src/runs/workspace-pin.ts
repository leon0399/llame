import { type WorkspacePin } from '../chats/workspace-binding';
import { type Chat } from '../db/schema';

/** Recovery checks the accepted scope, never reconstructs it from a new binding. */
export function workspacePinAvailable(
  pin: WorkspacePin | null | undefined,
  chat:
    | Pick<
        Chat,
        'workspaceRoot' | 'workspaceExecutorId' | 'workspaceGeneration'
      >
    | undefined,
  checkedRoot: string | undefined,
): boolean {
  return (
    pin?.kind === 'active' &&
    chat?.workspaceRoot === pin.root &&
    chat.workspaceExecutorId === pin.executorId &&
    chat.workspaceGeneration === pin.generation &&
    checkedRoot === pin.root
  );
}
