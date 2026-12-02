"use client";

import { LockIcon, LockOpenIcon } from "lucide-react";

import { Button } from "@workspace/ui/components/button";
import { Spinner } from "@workspace/ui/components/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip";

import { useSetChatWorkspacePin } from "@/lib/services/chat/management";
import { useOpenChat } from "@/lib/services/chat/queries";
import type { ChatWorkspace } from "@/lib/services/chat/queries";

/** Compact owner pin action on the Workspace path row. Scope help stays in its tooltip. */
export function WorkspacePinControl({
  workspace: { root, pin },
  pending,
  disabled = false,
  onToggle,
}: {
  /** Current binding and pin, including a retained pin with an unavailable root. */
  workspace: ChatWorkspace;
  /** Show a spinner and disable updates while saving. */
  pending: boolean;
  /** Disable updates without showing progress, such as for an archived Chat. */
  disabled?: boolean;
  /** Request the opposite pin state using the current binding generation. */
  onToggle: () => void;
}) {
  const label = pin === null ? "Pin Workspace" : "Unpin Workspace";
  const Icon = pending ? Spinner : pin === null ? LockOpenIcon : LockIcon;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant={pin === null ? "ghost" : "secondary"}
            size="icon-sm"
            disabled={pending || disabled}
            onClick={onToggle}
          />
        }
        aria-label={label}
        aria-pressed={pin !== null}
        aria-busy={pending}
      >
        <Icon aria-hidden={!pending} />
      </TooltipTrigger>
      <TooltipContent>
        {label}
        {pin !== null && root === null
          ? ": Workspace unavailable; covered tools are blocked."
          : ": restrict Workspace changes, Machine edits/writes, and Bash working directories."}
        {" The pin does not inspect commands or confine processes."}
      </TooltipContent>
    </Tooltip>
  );
}

export function ChatWorkspacePinControl({ chatId }: { chatId: string }) {
  const chat = useOpenChat(chatId, { fetch: false });
  const mutation = useSetChatWorkspacePin();

  if (
    chat === undefined ||
    (chat.workspace.root === null && chat.workspace.pin === null)
  )
    return null;

  return (
    <WorkspacePinControl
      workspace={chat.workspace}
      pending={mutation.isPending}
      disabled={chat.archivedAt !== null}
      onToggle={() =>
        mutation.mutate({
          id: chatId,
          generation: chat.workspaceGeneration,
          pinned: chat.workspace.pin === null,
        })
      }
    />
  );
}
