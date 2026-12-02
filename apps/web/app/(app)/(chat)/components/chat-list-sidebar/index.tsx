"use client";

import { buttonVariants } from "@workspace/ui/components/button";
import { Kbd } from "@workspace/ui/components/kbd";
import {
  Sidebar,
  SidebarContent,
  useSidebar,
} from "@workspace/ui/components/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip";
import { cn } from "@workspace/ui/lib/utils";
import { SquarePenIcon } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { topBarClasses } from "@/app/shell/top-bar";
import { useShortcutHint } from "@/lib/shortcuts/shortcuts-context";
import { ListViewMenu, useChatListShow } from "../chat-list-view";
import { ChatList } from "./chat-list";
import { requestNewChat } from "@/lib/new-chat";

/** The rail's new-chat button. Its tooltip names the owner's New chat
 *  chord, which the main rail binds. */
function NewChatButton() {
  const hint = useShortcutHint("chat.new");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            href="/"
            onNavigate={requestNewChat}
            prefetch={false}
            aria-keyshortcuts={hint.aria}
            className={cn(
              buttonVariants({ variant: "ghost", size: "icon" }),
              "size-8",
            )}
          />
        }
      >
        <SquarePenIcon />
        <span className="sr-only">New chat</span>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="end">
        <span className="flex items-center gap-1.5">
          New chat
          <Kbd>{hint.label}</Kbd>
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

// Secondary (nested) sidebar listing chats. Desktop-only: on mobile the chat
// list renders inside the main sidebar's sheet instead (see AppSidebar).
export function ChatListSidebar() {
  const { isMobile } = useSidebar();
  const pathname = usePathname();
  const view = useChatListShow();

  // Unmount on mobile — the sheet owns the chat list there; keeping this
  // subtree mounted would double the list render and query subscriptions.
  // The `hidden md:flex` classes below cover the SSR paint, where isMobile
  // is not yet known. The /projects section swaps in its own rail
  // (ProjectListSidebar) instead of this one; /gallery and /settings have none.
  if (
    isMobile ||
    /^\/(projects|gallery|settings|repositories)(\/|$)/.test(pathname)
  ) {
    return null;
  }

  return (
    <Sidebar collapsible="none" className="hidden w-64 shrink-0 md:flex">
      <div className={cn(topBarClasses, "gap-2 pr-1.5 pl-3")}>
        <span className="flex-1 text-sm font-semibold">Chats</span>
        <ListViewMenu {...view} />
        <NewChatButton />
      </div>

      <SidebarContent>
        <ChatList />
      </SidebarContent>
    </Sidebar>
  );
}
