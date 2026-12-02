import { useMutation, useQueryClient } from "@tanstack/react-query";

import type { CheckoutResponse } from "../../api/generated/models";
import {
  registerCheckout as registerCheckoutEndpoint,
  deleteCheckout as deleteCheckoutEndpoint,
  removeCheckoutWorktree as removeCheckoutWorktreeEndpoint,
} from "../../api/generated/checkouts/checkouts";
import { createAuthenticatedBrowserFetch } from "../../api/fetch";
import { repositoryQueryKeys } from "../repositories/queries";

import { checkoutQueryKeys } from "./queries";

function authenticatedFetch(): typeof fetch {
  return createAuthenticatedBrowserFetch(globalThis.fetch);
}

/*
 * Checkout writes: registration and guarded worktree removal. Both callers
 * render the server's typed refusal inline (the dialog, or the worktree row),
 * so these hooks do not add a second, generic toast — the refusal sentence is
 * the one a reader needs, and a toast behind a dialog's scrim would be the
 * wrong place for it.
 */

/**
 * What the registration form collects: the path, and optionally the repository
 * or the remote that selects one. The executor is not a field — the route
 * derives it from the path itself: a `machine://<name>/…` locator names its
 * own Machine, and a plain absolute path names `machines.default`.
 */
export type RegisterCheckoutInput = {
  path: string;
  repositoryId?: string;
  remote?: string;
};

export async function registerCheckout(
  input: RegisterCheckoutInput,
): Promise<CheckoutResponse> {
  return registerCheckoutEndpoint(
    {
      path: input.path,
      repositoryId: input.repositoryId,
      remote: input.remote,
    },
    undefined,
    authenticatedFetch(),
  );
}

export function useRegisterCheckout() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: registerCheckout,
    onSuccess: () => {
      // Registration can adopt a repository it has not seen and record a
      // worktree under its main clone, so both reads move.
      queryClient.invalidateQueries({ queryKey: checkoutQueryKeys.all });
      queryClient.invalidateQueries({ queryKey: repositoryQueryKeys.list() });
    },
  });
}

/** The guarded removal: the route refuses a dirty tree or unpushed commits. */
export async function removeCheckoutWorktree(
  id: string,
  force = false,
): Promise<void> {
  await removeCheckoutWorktreeEndpoint(
    id,
    force ? { force: true } : undefined,
    undefined,
    authenticatedFetch(),
  );
}

export function useRemoveCheckoutWorktree() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, force }: { id: string; force: boolean }) =>
      removeCheckoutWorktree(id, force),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: checkoutQueryKeys.all });
    },
    retry: false,
  });
}

/** Forget an owned checkout without contacting its Machine or deleting files. */
export async function unregisterCheckout(id: string): Promise<void> {
  await deleteCheckoutEndpoint(id, undefined, authenticatedFetch());
}

export function useUnregisterCheckout() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: unregisterCheckout,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: checkoutQueryKeys.all });
    },
    retry: false,
  });
}
