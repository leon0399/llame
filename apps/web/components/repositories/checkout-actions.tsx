"use client";

import { useState } from "react";
import { MoreHorizontalIcon } from "lucide-react";
import { z } from "zod";
import { Button } from "@workspace/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu";

import { ConfirmDeleteDialog } from "@/components/confirm-delete-dialog";
import type {
  CheckoutWorktreeOwnerMetadataResponse,
  RegisteredCheckoutWorktreeEntryResponse,
} from "@/lib/api/generated/models";
import {
  useRemoveCheckoutWorktree,
  useUnregisterCheckout,
} from "@/lib/services/checkouts/mutations";
import { repositoryFailureMessage } from "@/lib/services/repositories/failure";
import { getApiErrorInfo, getApiErrorStatus } from "@/lib/api/errors";

type Action = "remove" | "force" | "unregister";

type Props = {
  checkout: CheckoutWorktreeOwnerMetadataResponse;
  observation: RegisteredCheckoutWorktreeEntryResponse["observation"] | null;
  observedAt: string | null;
  blocked: boolean;
  onFailure: (message: string | null) => void;
};

function CheckoutMenuTrigger({
  path,
  pending,
}: {
  path: string;
  pending: boolean;
}) {
  return (
    <DropdownMenuTrigger
      render={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Actions for ${path}`}
          disabled={pending}
        />
      }
    >
      <MoreHorizontalIcon />
    </DropdownMenuTrigger>
  );
}

function CheckoutMenu({
  checkout,
  blocked,
  pending,
  onAction,
}: Pick<Props, "checkout"> & {
  blocked: { remove: boolean; force: boolean };
  pending: boolean;
  onAction: (action: Action) => void;
}) {
  return (
    <DropdownMenu>
      <CheckoutMenuTrigger path={checkout.path} pending={pending} />
      <DropdownMenuContent align="end">
        <DropdownMenuGroup>
          {checkout.kind === "worktree" ? (
            <>
              <DropdownMenuItem
                disabled={blocked.remove}
                onClick={() => onAction("remove")}
              >
                Remove worktree
              </DropdownMenuItem>
              <DropdownMenuItem
                variant="destructive"
                disabled={blocked.force}
                onClick={() => onAction("force")}
              >
                Force remove
              </DropdownMenuItem>
            </>
          ) : null}
          <DropdownMenuItem onClick={() => onAction("unregister")}>
            Unregister checkout
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const ACTION_COPY = {
  remove: {
    title: "Remove worktree?",
    label: "Remove",
    warning:
      "Uncommitted changes or unpushed commits can prevent ordinary removal.",
  },
  force: {
    title: "Force remove worktree?",
    label: "Force remove",
    warning:
      "Staged, unstaged, untracked and submodule files can be discarded. Commits stored only in submodules can be lost. Detached commits can become unreachable. Force does not bypass host policy, active Runs/jobs or locks.",
  },
  unregister: {
    title: "Unregister checkout?",
    label: "Unregister",
    warning:
      "Only the registration is removed. Files and existing Chat Workspaces remain. Main checkouts with registered worktrees cannot be unregistered.",
  },
};

type DescriptionProps = Pick<
  Props,
  "checkout" | "observation" | "observedAt"
> & { action: Action };

function ActionDescription({
  checkout,
  observation,
  observedAt,
  action,
}: DescriptionProps) {
  const ref =
    observation?.state === "observed" ||
    observation?.state === "directory_missing"
      ? `${observation.branch ?? "Detached HEAD"}${observation.head === null ? " (no commit)" : ` @ ${observation.head.slice(0, 12)}`}`
      : "Unavailable";

  const freshness =
    observedAt === null
      ? "Not observed yet."
      : `Observed ${new Date(observedAt).toLocaleString()}.`;

  return (
    <>
      <span className="block break-all">{checkout.path}</span>
      <span className="block">Machine: {checkout.executorId}.</span>
      {action === "unregister" ? null : (
        <span className="block">
          Latest known ref: {ref}. {freshness} The worktree entry and its Git
          registration are removed. Attached worktree branches remain. Symlinks
          are unlinked; their targets remain untouched.
        </span>
      )}
      <span className="block">{ACTION_COPY[action].warning}</span>
    </>
  );
}

function useCheckoutAction(
  checkout: Props["checkout"],
  onFailure: Props["onFailure"],
) {
  const [action, setAction] = useState<Action | null>(null);
  const [forceBlocked, setForceBlocked] = useState(false);
  const remove = useRemoveCheckoutWorktree();
  const unregister = useUnregisterCheckout();
  const pending = remove.isPending || unregister.isPending;

  const confirm = () => {
    if (pending || action === null) return;
    onFailure(null);

    const callbacks = {
      onSuccess: () => setAction(null),
      onError: (error: Error) => {
        if (action !== "unregister") {
          const blocked = forceRefusal(error);

          if (blocked !== null) setForceBlocked(blocked);
        }

        setAction(null);
        onFailure(
          repositoryFailureMessage(error, "The checkout could not be changed."),
        );
      },
    };

    if (action === "unregister") unregister.mutate(checkout.id, callbacks);
    else
      remove.mutate({ id: checkout.id, force: action === "force" }, callbacks);
  };

  return { action, setAction, pending, confirm, forceBlocked };
}

const refusalCode = z.object({
  code: z.enum([
    "permission_denied",
    "tool_not_allowed",
    "worktree_in_use",
    "worktree_not_clean",
  ]),
});

function forceRefusal(error: unknown) {
  if (getApiErrorStatus(error) === 403) return true;
  const parsed = refusalCode.safeParse(getApiErrorInfo(error));

  return parsed.success ? parsed.data.code !== "worktree_not_clean" : null;
}

type ConfirmationProps = Props & {
  action: ReturnType<typeof useCheckoutAction>;
};

function CheckoutActionConfirmation({ action, ...props }: ConfirmationProps) {
  if (action.action === null) return null;
  const copy = ACTION_COPY[action.action];

  return (
    <ConfirmDeleteDialog
      open
      onOpenChange={(open) => {
        if (!open && !action.pending) action.setAction(null);
      }}
      title={copy.title}
      description={
        <ActionDescription
          checkout={props.checkout}
          observation={props.observation}
          observedAt={props.observedAt}
          action={action.action}
        />
      }
      confirmLabel={copy.label}
      onConfirm={action.confirm}
      isPending={action.pending}
    />
  );
}

/** Separate owner actions; ordinary failures never escalate into force. */
export function CheckoutActions(props: Props) {
  const action = useCheckoutAction(props.checkout, props.onFailure);

  const locked =
    props.observation !== null &&
    "locked" in props.observation &&
    props.observation.locked === true;

  return (
    <>
      <CheckoutMenu
        checkout={props.checkout}
        blocked={{
          remove: props.blocked || locked,
          force: props.blocked || locked || action.forceBlocked,
        }}
        pending={action.pending}
        onAction={action.setAction}
      />
      <CheckoutActionConfirmation {...props} action={action} />
    </>
  );
}
