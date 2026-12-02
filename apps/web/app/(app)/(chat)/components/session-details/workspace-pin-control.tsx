"use client";

import { PinIcon, PinOffIcon } from "lucide-react";

import { Button } from "@workspace/ui/components/button";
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
  onToggle,
}: {
  /** Current binding and pin, including a retained pin with an unavailable root. */
  workspace: ChatWorkspace;
  /** Disable updates while saving or when the Chat is archived. */
  pending: boolean;
  /** Request the opposite pin state using the current binding generation. */
  onToggle: () => void;
}) {
  const label = pin === null ? "Pin Workspace" : "Unpin Workspace";

  return (
    <Tooltip>
      <TooltipTrigger
        render={<Button variant="ghost" size="icon-sm" />}
        aria-label={label}
        aria-pressed={pin !== null}
        disabled={pending}
        onClick={onToggle}
      >
        {pin === null ? <PinIcon /> : <PinOffIcon />}
      </TooltipTrigger>
      <TooltipContent>
        {label}
        {pin !== null && root === null
          ? ": Workspace unavailable; covered tools are blocked."
          : ": restrict Workspace changes and write locations, not Bash commands."}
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
      pending={mutation.isPending || chat.archivedAt !== null}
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
