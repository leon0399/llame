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
import type { WorkspacePin } from "@/lib/services/chat/queries";

export function WorkspacePinControl({
  pin,
  pending,
  onToggle,
}: {
  pin: WorkspacePin | null;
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
            : pin.kind === "active"
              ? "Workspace pinned"
              : "Workspace pin unavailable"}
        </AlertTitle>
        <AlertDescription>
          {pin?.kind === "unavailable"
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
    (chat.workspaceRoot === null && chat.workspacePin === null)
  )
    return null;

  return (
    <WorkspacePinControl
      pin={chat.workspacePin}
      pending={mutation.isPending || chat.archivedAt !== null}
      onToggle={() =>
        mutation.mutate({
          id: chatId,
          generation: chat.workspaceGeneration,
          pinned: chat.workspacePin === null,
        })
      }
    />
  );
}
