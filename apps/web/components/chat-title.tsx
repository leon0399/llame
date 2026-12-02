"use client";

import { cn } from "@workspace/ui/lib/utils";
import { useOptionalActiveRuns } from "@/contexts/active-runs-context";
import { SidebarRowTitle } from "@/components/sidebar-row-title";
import { useChatQuery } from "@/lib/services/chat/queries";

// Placeholder for an untitled Chat (title === null, generation pending).
// Same literal as chat-item.tsx's UNTITLED_CHAT_LABEL, kept local per this
// repo's convention of a per-render-site constant.
const UNTITLED_CHAT_LABEL = "New chat";

/** Whether a live Run is producing the Chat's reply, and so its title.
 *  The sidebar's rule: a Run waiting on jobs or quota is not naming it. */
function useNaming(id: string) {
  const runs = useOptionalActiveRuns();
  const status = runs?.runStatusByChatId.get(id);

  return (
    (runs?.activeChatIds.has(id) ?? false) &&
    status !== "awaiting_jobs" &&
    status !== "awaiting_quota"
  );
}

/**
 * A Chat's display name from only its id: the owner Chat card, read from
 * the shared `chatQueryKeys.detail` cache entry, so a title the sidebar or
 * the Chat page already loaded costs no request, and a live update renames
 * it in place. `known` is false while the card is loading or unreadable;
 * `muted` marks text that is not a current title, an archived Chat's
 * included; `shimmer` marks the placeholder of a Chat a live Run is still
 * naming.
 */
export function useChatTitle(id: string) {
  const chat = useChatQuery(id);
  const naming = useNaming(id);

  // A known title outlives a failed refetch: TanStack keeps `data` then.
  if (chat.data === undefined)
    return {
      title: chat.isError ? "Chat unavailable" : "Loading…",
      known: false,
      archived: false,
      muted: true,
      shimmer: false,
    };

  const archived = chat.data.archivedAt !== null;

  if (chat.data.title === null)
    return {
      title: UNTITLED_CHAT_LABEL,
      known: true,
      archived,
      muted: archived || !naming,
      shimmer: !archived && naming,
    };

  return {
    title: chat.data.title,
    known: true,
    archived,
    muted: archived,
    shimmer: false,
  };
}

/**
 * The name of the Chat with `id`, on one line, behaving like a sidebar row
 * title wherever it is shown: a cut-off name fades and scrolls to its end on
 * hover, a placeholder a live Run is naming shimmers, and a generated or
 * renamed title retypes in place. Use it where a surface holds a Chat id but
 * not its card; a list that already has the card renders `title` directly.
 *
 * @summary a Chat's name by id, with the sidebar's hover scroll and shimmer
 */
export function ChatTitle({ id }: { id: string }) {
  const { title, known, muted, shimmer } = useChatTitle(id);

  // Loading is not a name: the title mounts only once it is known, so its
  // first value appears at once and only a later naming or rename retypes.
  if (!known)
    return (
      <span className="min-w-0 flex-1 truncate text-muted-foreground">
        {title}
      </span>
    );

  return (
    // SidebarRowTitle measures and scrolls inside a sidebar menu-item row;
    // this span is that row, as `PinRowSurface` is for pinned rows, so the
    // title scrolls on hover and gates its tooltip in any container.
    <span data-sidebar="menu-item" className="group/menu-item min-w-0 flex-1">
      <SidebarRowTitle
        text={title}
        animateChanges
        shimmer={shimmer}
        className={cn(muted && "text-muted-foreground")}
      />
    </span>
  );
}
