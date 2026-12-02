import {
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";

import type { ChatResponse } from "../../api/generated/models";

import {
  deleteChat as deleteChatEndpoint,
  updateChat,
} from "../../api/generated/chats/chats";
import { getApiErrorStatus } from "../../api/errors";
import { createAuthenticatedBrowserFetch } from "../../api/fetch";
import { toast } from "@workspace/ui/components/sonner";
import { pinQueryKeys } from "../pins/queries";
import { chatQueryKeys } from "./queries";

/**
 * Chat management — rename and hard-delete via the owner-scoped
 * PATCH/DELETE /chats/:id resource endpoints. The delete cascades the chat's
 * messages/runs. Mutations invalidate the chat list on success; a failure
 * (network / validation) surfaces a toast rather than failing silently.
 *
 * Pinning is NOT here — it moved to the unified /api/v1/pins resource
 * (lib/services/pins/mutations.ts, rework-item-pinning). Rename/delete still
 * invalidate the pins list (design D5a): a pinned chat's title changing, or
 * the chat vanishing, must be reflected the next time the rail/list reads
 * GET /pins — the pins cache holds its own denormalized copy of the title.
 */
export async function renameChat(id: string, title: string): Promise<void> {
  await updateChat(
    id,
    { title },
    undefined,
    createAuthenticatedBrowserFetch(globalThis.fetch),
  );
}

export function invalidateRenamedChat(
  queryClient: QueryClient,
  id: string,
): void {
  queryClient.invalidateQueries({ queryKey: chatQueryKeys.lists() });
  queryClient.invalidateQueries({
    queryKey: chatQueryKeys.detail(id),
    exact: true,
  });
  queryClient.invalidateQueries({ queryKey: pinQueryKeys.list() });
}

export function useRenameChat() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      renameChat(id, title),
    // lists() is a prefix of infinite() (the grouped list), so this
    // invalidates the sidebar history too.
    onSuccess: (_data, { id }) => invalidateRenamedChat(queryClient, id),
    onError: () => toast.error("Couldn't rename the chat."),
  });
}

export async function setChatArchive(
  id: string,
  archived: boolean,
): Promise<ChatResponse | undefined> {
  return updateChat(
    id,
    { archived },
    undefined,
    createAuthenticatedBrowserFetch(globalThis.fetch),
  );
}

export function useSetChatArchive() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, archived }: { id: string; archived: boolean }) =>
      setChatArchive(id, archived),
    onSuccess: (chat, { id }) => {
      // The open chat leaves the Active list on refetch but stays listed via
      // its detail card (see useOpenChat); seed it so the row never blinks.
      if (chat) queryClient.setQueryData(chatQueryKeys.detail(id), chat);
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.lists() });
      queryClient.invalidateQueries({ queryKey: pinQueryKeys.list() });
    },
    onError: (_err, { archived }) =>
      toast.error(
        archived
          ? "Couldn't archive the chat."
          : "Couldn't unarchive the chat.",
      ),
  });
}

export async function deleteChat(id: string): Promise<void> {
  try {
    await deleteChatEndpoint(
      id,
      undefined,
      createAuthenticatedBrowserFetch(globalThis.fetch),
    );
  } catch (error) {
    // 404 = already gone (e.g. a double-click's second request). That IS the
    // desired end state, so treat delete as idempotent rather than erroring.
    if (getApiErrorStatus(error) === 404) return;
    throw error;
  }
}

export function useDeleteChat() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => deleteChat(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.lists() });
      queryClient.invalidateQueries({ queryKey: pinQueryKeys.list() });
    },
    onError: () => toast.error("Couldn't delete the chat."),
  });
}

export type ChatVisibility = "private" | "public";

export async function setChatVisibility(
  id: string,
  visibility: ChatVisibility,
): Promise<void> {
  await updateChat(
    id,
    { visibility },
    undefined,
    createAuthenticatedBrowserFetch(globalThis.fetch),
  );
}

export function useSetChatVisibility() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      id,
      visibility,
    }: {
      id: string;
      visibility: ChatVisibility;
    }) => setChatVisibility(id, visibility),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.lists() }),
    onError: () => toast.error("Couldn't update sharing for this chat."),
  });
}

/** Pin or unpin the current Workspace with the generation the owner read. */
export async function setChatWorkspacePin(
  id: string,
  generation: number,
  pinned: boolean,
): Promise<void> {
  const patch = {
    workspace: {
      generation,
      pin: pinned ? ("workspace-write" as const) : null,
    },
  };

  await updateChat(
    id,
    patch,
    undefined,
    createAuthenticatedBrowserFetch(globalThis.fetch),
  );
}

export function useSetChatWorkspacePin() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      id,
      generation,
      pinned,
    }: {
      id: string;
      generation: number;
      pinned: boolean;
    }) => setChatWorkspacePin(id, generation, pinned),
    onSettled: (_data, _error, { id }) => {
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.lists() });
      queryClient.invalidateQueries({
        queryKey: chatQueryKeys.detail(id),
        exact: true,
      });
    },
    onError: () => toast.error("Couldn't update the Workspace pin."),
  });
}
