import { queryOptions } from "@tanstack/react-query";
import { z } from "zod";

import type {
  CheckoutWorktreeOwnerMetadataResponse,
  CheckoutWorktreeTreeResponse,
} from "../../api/generated/models";
import { listCheckoutWorktrees } from "../../api/generated/checkouts/checkouts";
import { createAuthenticatedBrowserFetch } from "../../api/fetch";
import { getApiErrorInfo, getApiErrorStatus } from "../../api/errors";
import { checkoutQueryKeys } from "./queries";
import { withInventorySlot } from "./inventory-slots";

export type CheckoutInventoryRead =
  | { state: "observed"; snapshot: CheckoutWorktreeTreeResponse }
  | {
      state: "unavailable";
      snapshot: CheckoutWorktreeTreeResponse | null;
      blocked: boolean;
      message: string;
    }
  | { state: "denied" | "gone" | "refused"; message: string };

const failure = z.object({
  code: z.string(),
  message: z.string().trim().min(1),
});

const availabilityCodes = new Set([
  "executor_unavailable",
  "machine_unavailable",
  "machine_identity_mismatch",
  "machine_update_required",
  "worktree_inventory_busy",
  "worktree_inventory_limit",
  "git_failed",
]);

export function inventorySnapshot(read: CheckoutInventoryRead | undefined) {
  return read?.state === "observed" || read?.state === "unavailable"
    ? read.snapshot
    : null;
}

export function inventoryBlocksRemoval(
  read: CheckoutInventoryRead | undefined,
) {
  return read?.state === "unavailable"
    ? read.blocked
    : read?.state === "denied" ||
        read?.state === "gone" ||
        read?.state === "refused";
}

/** A successful tree read includes the current owner registrations, even when Git is partial. */
export function inventoryRegisteredChildren(
  read: CheckoutInventoryRead | undefined,
  fallback: ReadonlyArray<CheckoutWorktreeOwnerMetadataResponse>,
): ReadonlyArray<CheckoutWorktreeOwnerMetadataResponse> {
  if (read?.state !== "observed") return fallback;

  return read.snapshot.entries.flatMap((entry) =>
    entry.kind === "registered" ? [entry.checkout] : [],
  );
}

async function fetchInventory(input: {
  id: string;
  signal: AbortSignal;
  previous: CheckoutInventoryRead | undefined;
}): Promise<CheckoutInventoryRead> {
  try {
    const snapshot = await listCheckoutWorktrees(
      input.id,
      { signal: input.signal },
      createAuthenticatedBrowserFetch(globalThis.fetch),
    );

    return { state: "observed", snapshot };
  } catch (error) {
    if (input.signal.aborted || getApiErrorStatus(error) === 401) throw error;
    const status = getApiErrorStatus(error);
    const parsed = failure.safeParse(getApiErrorInfo(error));

    const message = parsed.success
      ? parsed.data.message
      : "Live worktree information is unavailable.";

    const code = parsed.success ? parsed.data.code : undefined;

    if (
      status === 403 ||
      code === "permission_denied" ||
      code === "tool_not_allowed"
    )
      return { state: "denied", message };

    if (status === 404) return { state: "gone", message };

    if (code !== undefined && !availabilityCodes.has(code))
      return { state: "refused", message };

    if (status !== undefined && status < 500)
      return { state: "refused", message };

    return {
      state: "unavailable",
      snapshot: inventorySnapshot(input.previous),
      blocked: inventoryBlocksRemoval(input.previous),
      message,
    };
  }
}

export function checkoutInventoryOptions(id: string) {
  return queryOptions({
    queryKey: checkoutQueryKeys.inventory(id),
    queryFn: async ({ signal, client, queryKey }) => {
      const result = await withInventorySlot(client, signal, () =>
        fetchInventory({
          id,
          signal,
          previous: client.getQueryData<CheckoutInventoryRead>(queryKey),
        }),
      );

      if (result.state === "gone")
        void client.invalidateQueries({ queryKey: checkoutQueryKeys.lists() });

      return result;
    },
    retry: false,
    staleTime: (query) => {
      const snapshot = inventorySnapshot(query.state.data);

      if (snapshot === null)
        // A failure with nothing observed stays until Refresh: a window
        // focus is not a reason to ask an offline or denied Machine again.
        return query.state.data === undefined ? 0 : Infinity;

      return Math.max(
        0,
        Date.parse(snapshot.expiresAt) - query.state.dataUpdatedAt,
      );
    },
    refetchOnWindowFocus: (query) => {
      const snapshot = inventorySnapshot(query.state.data);

      return snapshot === null || Date.now() >= Date.parse(snapshot.expiresAt);
    },
  });
}
