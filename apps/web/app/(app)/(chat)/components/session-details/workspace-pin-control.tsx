"use client";

import { PinIcon, PinOffIcon } from "lucide-react";

import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@workspace/ui/components/alert";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@workspace/ui/components/sidebar";

import { useSetChatWorkspacePin } from "@/lib/services/chat/management";
import { useOpenChat } from "@/lib/services/chat/queries";
import type { ChatWorkspace } from "@/lib/services/chat/queries";

export function WorkspacePinControl({
  workspace: { root, pin },
  pending,
  onToggle,
}: {
  workspace: ChatWorkspace;
  pending: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="flex flex-col gap-2 px-2 pb-2">
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton disabled={pending} onClick={onToggle}>
            {pin === null ? <PinIcon /> : <PinOffIcon />}
            <span>{pin === null ? "Pin Workspace" : "Unpin Workspace"}</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
      <Alert>
        <AlertTitle>
          {pin === null
            ? "Workspace unpinned"
            : root !== null
              ? "Workspace pinned"
              : "Workspace pin unavailable"}
        </AlertTitle>
        <AlertDescription>
          {pin !== null && root === null
            ? "Covered tools are blocked until you remove the pin. "
            : "Pinning restricts Workspace transitions, Machine edits, writes, and Bash working directories. "}
          Bash retains its native authority. The pin does not inspect commands
          or confine processes. Reads, Knowledge, and connectors keep their
          existing permissions. Pin changes require an idle Session.
        </AlertDescription>
      </Alert>
    </div>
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
