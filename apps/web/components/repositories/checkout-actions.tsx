"use client";

import {
  createContext,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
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
import { machinePathFromRoot } from "@/lib/services/machines/locator";

type Action = "remove" | "force" | "unregister";

type ForceRefusalState = {
  blocked: ReadonlySet<string>;
  set: (id: string, blocked: boolean) => void;
};

const ForceRefusals = createContext<ForceRefusalState | null>(null);

/** Force refusals by checkout id, held above the expandable rows: collapsing
 *  a main checkout unmounts its rows, and a refusal must not disappear with
 *  them before an ordinary removal rechecks the condition. */
export function ForceRefusalScope({ children }: { children: ReactNode }) {
  const [blocked, setBlocked] = useState<ReadonlySet<string>>(() => new Set());

  const value = useMemo<ForceRefusalState>(
    () => ({
      blocked,
      set: (id, next) =>
        setBlocked((current) => {
          if (current.has(id) === next) return current;
          const copy = new Set(current);

          if (next) copy.add(id);
          else copy.delete(id);

          return copy;
        }),
    }),
    [blocked],
  );

  return (
    <ForceRefusals.Provider value={value}>{children}</ForceRefusals.Provider>
  );
}

function useForceRefusal(id: string) {
  const scope = useContext(ForceRefusals);

  if (scope === null)
    throw new Error("CheckoutActions must render inside ForceRefusalScope.");

  return {
    blocked: scope.blocked.has(id),
    set: (next: boolean) => scope.set(id, next),
  };
}

type Props = {
  checkout: CheckoutWorktreeOwnerMetadataResponse;
  /** Registered worktrees under a main checkout; empty for a worktree. */
  worktrees: ReadonlyArray<string>;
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
      ? `${observation.branch ?? "Detached HEAD"}${observation.head === null ? " (no commit)" : ` @ ${observation.head.slice(0, 7)}`}`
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
  {
    checkout,
    worktrees,
    onFailure,
  }: Pick<Props, "checkout" | "worktrees" | "onFailure">,
  vetoed: (action: Action) => boolean,
) {
  const [action, setAction] = useState<Action | null>(null);
  const refusal = useForceRefusal(checkout.id);
  const remove = useRemoveCheckoutWorktree();
  const unregister = useUnregisterCheckout();
  const pending = remove.isPending || unregister.isPending;

  const confirm = () => {
    // The veto is read again here: inventory can deny or lock the worktree
    // while its confirmation is already open.
    if (pending || action === null || vetoed(action)) return;
    onFailure(null);

    const callbacks = {
      onSuccess: () => setAction(null),
      onError: (error: Error) => {
        if (action !== "unregister") {
          const blocked = forceRefusal(error);

          if (blocked !== null) refusal.set(blocked);
        }

        setAction(null);
        onFailure(failureMessage(error, worktrees));
      },
    };

    if (action === "unregister") unregister.mutate(checkout.id, callbacks);
    else
      remove.mutate({ id: checkout.id, force: action === "force" }, callbacks);
  };

  return {
    action,
    setAction,
    pending,
    confirm,
    forceBlocked: refusal.blocked,
    vetoed,
  };
}

const worktreesPresent = z.object({ code: z.literal("worktrees_present") });

/** The server's refusal, except that a main checkout's worktree guard names
 *  the worktrees the owner must unregister or remove first. */
function failureMessage(error: unknown, worktrees: ReadonlyArray<string>) {
  if (
    worktrees.length === 0 ||
    !worktreesPresent.safeParse(getApiErrorInfo(error)).success
  )
    return repositoryFailureMessage(
      error,
      "The checkout could not be changed.",
    );

  const paths = worktrees.map((path) => machinePathFromRoot(path) ?? path);
  const names = paths.map((path) => path.split("/").at(-1) ?? path);
  // Two worktrees can share a folder name; then only their paths tell them apart.
  const labels = new Set(names).size === names.length ? names : paths;

  return `Unregister or remove its worktrees first: ${labels.join(", ")}.`;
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
      confirmDisabled={action.vetoed(action.action)}
      isPending={action.pending}
    />
  );
}

/** Separate owner actions; ordinary failures never escalate into force. */
export function CheckoutActions(props: Props) {
  const refusal = useForceRefusal(props.checkout.id);

  const locked =
    props.observation !== null &&
    "locked" in props.observation &&
    props.observation.locked === true;

  const blocked = {
    remove: props.blocked || locked,
    force: props.blocked || locked || refusal.blocked,
  };

  const action = useCheckoutAction(
    props,
    (next) => next !== "unregister" && blocked[next],
  );

  return (
    <>
      <CheckoutMenu
        checkout={props.checkout}
        blocked={blocked}
        pending={action.pending}
        onAction={action.setAction}
      />
      <CheckoutActionConfirmation {...props} action={action} />
    </>
  );
}
