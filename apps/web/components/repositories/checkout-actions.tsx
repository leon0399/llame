"use client";

import { useState, type ReactNode } from "react";
import { FolderMinusIcon, MoreHorizontalIcon, UnlinkIcon } from "lucide-react";
import { z } from "zod";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@workspace/ui/components/alert-dialog";
import { Button } from "@workspace/ui/components/button";
import { Tip } from "@workspace/ui/components/custom/tip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu";
import { Kbd } from "@workspace/ui/components/kbd";
import { toast } from "@workspace/ui/components/sonner";

import type {
  CheckoutWorktreeOwnerMetadataResponse,
  RegisteredCheckoutWorktreeEntryResponse,
} from "@/lib/api/generated/models";
import {
  useRemoveCheckoutWorktree,
  useUnregisterCheckout,
} from "@/lib/services/checkouts/mutations";
import { repositoryFailureMessage } from "@/lib/services/repositories/failure";
import { getApiErrorInfo } from "@/lib/api/errors";
import { machinePathFromRoot } from "@/lib/services/machines/locator";

type Observation = RegisteredCheckoutWorktreeEntryResponse["observation"];

type Props = {
  checkout: CheckoutWorktreeOwnerMetadataResponse;
  /** Registered worktrees under a main checkout; empty for a worktree. */
  worktrees: ReadonlyArray<string>;
  /** The row's own menu groups, above its removal actions. */
  menuItems: ReactNode;
  observation: Observation | null;
  /** Host policy or an unreadable inventory forbids removal now. */
  blocked: boolean;
};

/** Which confirmation is open. Force is reachable only from a refused
 *  ordinary removal, and carries that refusal's reason. */
type Step =
  | { kind: "remove" }
  | { kind: "force"; reason: string }
  | { kind: "unregister" };

const failureCode = z.object({ code: z.string() });

function codeOf(error: unknown) {
  const parsed = failureCode.safeParse(getApiErrorInfo(error));

  return parsed.success ? parsed.data.code : null;
}

function leafOf(location: string) {
  const path = machinePathFromRoot(location) ?? location;

  return { path, name: path.split("/").at(-1) ?? path };
}

/** The worktrees a main checkout's unregister waits on, by folder name, or
 *  by path when two share a name. */
function worktreeLabels(worktrees: ReadonlyArray<string>) {
  const leaves = worktrees.map(leafOf);
  const names = leaves.map((leaf) => leaf.name);

  return (
    new Set(names).size === names.length
      ? names
      : leaves.map((leaf) => leaf.path)
  ).join(", ");
}

function useCheckoutAction({ checkout, worktrees, blocked }: Props) {
  const [step, setStep] = useState<Step | null>(null);
  const remove = useRemoveCheckoutWorktree();
  const unregister = useUnregisterCheckout();
  const pending = remove.isPending || unregister.isPending;

  const fail = (error: unknown) => {
    setStep(null);
    toast.error(
      codeOf(error) === "worktrees_present" && worktrees.length > 0
        ? `Unregister or remove its worktrees first: ${worktreeLabels(worktrees)}.`
        : repositoryFailureMessage(error, "The checkout could not be changed."),
    );
  };

  const submit = (next: Step) => {
    // Inventory can deny or lock the worktree while a dialog is open.
    if (pending || (next.kind !== "unregister" && blocked)) return;

    const done = { onSuccess: () => setStep(null), onError: fail };

    if (next.kind === "unregister") unregister.mutate(checkout.id, done);
    else if (next.kind === "force")
      remove.mutate({ id: checkout.id, force: true }, done);
    else
      remove.mutate(
        { id: checkout.id, force: false },
        {
          onSuccess: done.onSuccess,
          // Only local work escalates; policy and active use refuse both modes.
          onError: (error) =>
            codeOf(error) === "worktree_not_clean"
              ? setStep({
                  kind: "force",
                  reason: repositoryFailureMessage(error, "Git kept it."),
                })
              : fail(error),
        },
      );
  };

  return { step, setStep, pending, submit };
}

type Action = ReturnType<typeof useCheckoutAction>;

function refLabel(observation: Observation | null) {
  if (
    observation?.state !== "observed" &&
    observation?.state !== "directory_missing"
  )
    return null;

  return observation.branch ?? "a detached HEAD";
}

const COPY = {
  remove: { title: "Remove worktree?", label: "Remove" },
  force: { title: "Force remove worktree?", label: "Force remove" },
  unregister: { title: "Unregister checkout?", label: "Unregister" },
};

/** A path or branch inside dialog prose, set like the rows set it. */
function Mono({ children }: { children: ReactNode }) {
  return <code className="font-mono text-xs break-words">{children}</code>;
}

type DescriptionProps = Pick<Props, "checkout" | "observation" | "worktrees">;

/** Where the step acts: the path in mono, then its Machine. */
function Where({ checkout }: Pick<Props, "checkout">) {
  return (
    <>
      <Mono>{leafOf(checkout.path).path}</Mono> on {checkout.executorId}
    </>
  );
}

function UnregisterText({ checkout, worktrees }: DescriptionProps) {
  return worktrees.length > 0 ? (
    <>
      Unregister or remove its worktrees first:{" "}
      <Mono>{worktreeLabels(worktrees)}</Mono>.
    </>
  ) : (
    <>
      llame forgets <Where checkout={checkout} />. Its files and Chat Workspaces
      stay.
    </>
  );
}

function RemoveText({ checkout, observation }: DescriptionProps) {
  const branch = refLabel(observation);

  return (
    <>
      Deletes <Where checkout={checkout} />
      {branch === null ? null : (
        <>
          ; the branch <Mono>{branch}</Mono> stays
        </>
      )}
      . Git keeps a worktree with uncommitted or unpushed work.
    </>
  );
}

function ForceText({
  checkout,
  observation,
  reason,
}: DescriptionProps & { reason: string }) {
  const branch = refLabel(observation);

  return (
    <>
      <span className="block text-destructive">{reason}</span>
      <span className="block">
        Force deletes <Where checkout={checkout} /> with its uncommitted,
        untracked and submodule files.{" "}
        {branch === null ? (
          "Commits on no branch can be lost."
        ) : (
          <>
            The branch <Mono>{branch}</Mono> stays; commits on no branch can be
            lost.
          </>
        )}
      </span>
    </>
  );
}

/** What the open step does, in two short sentences at most. */
function StepDescription({
  step,
  ...props
}: DescriptionProps & { step: Step }) {
  if (step.kind === "unregister") return <UnregisterText {...props} />;

  if (step.kind === "remove") return <RemoveText {...props} />;

  return <ForceText {...props} reason={step.reason} />;
}

function StepFooter({
  step,
  action,
  disabled,
}: {
  step: Step;
  action: Action;
  disabled: boolean;
}) {
  return (
    <AlertDialogFooter>
      <AlertDialogCancel disabled={action.pending}>Cancel</AlertDialogCancel>
      <AlertDialogAction
        variant={step.kind === "force" ? "destructive" : "default"}
        disabled={disabled}
        onClick={(event) => {
          // Stay open until the request settles; a refusal can turn this
          // dialog into the force step.
          event.preventDefault();
          action.submit(step);
        }}
      >
        {COPY[step.kind].label}
      </AlertDialogAction>
    </AlertDialogFooter>
  );
}

function StepDialog({ action, ...props }: Props & { action: Action }) {
  const { step } = action;

  if (step === null) return null;

  const confirmDisabled =
    action.pending ||
    (step.kind === "unregister" ? props.worktrees.length > 0 : props.blocked);

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !action.pending) action.setStep(null);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{COPY[step.kind].title}</AlertDialogTitle>
          <AlertDialogDescription>
            <StepDescription step={step} {...props} />
          </AlertDialogDescription>
        </AlertDialogHeader>
        {step.kind === "remove" ? (
          <Tip>
            hold <Kbd>Shift</Kbd> as you click Remove worktree to skip this
            dialog next time.
          </Tip>
        ) : null}
        <StepFooter step={step} action={action} disabled={confirmDisabled} />
      </AlertDialogContent>
    </AlertDialog>
  );
}

function LockedNote() {
  return (
    <DropdownMenuLabel inset>
      Unlock with <code>git worktree unlock</code> to remove.
    </DropdownMenuLabel>
  );
}

/** Remove worktree; Shift skips its confirmation. A Git lock disables it
 *  and says how to lift the lock. */
function RemoveItem({
  action,
  locked,
  blocked,
}: {
  action: Action;
  locked: boolean;
  blocked: boolean;
}) {
  return (
    <>
      <DropdownMenuItem
        disabled={blocked || locked}
        onClick={(event) =>
          event.shiftKey
            ? action.submit({ kind: "remove" })
            : action.setStep({ kind: "remove" })
        }
      >
        <FolderMinusIcon aria-hidden="true" />
        Remove worktree
      </DropdownMenuItem>
      {locked ? <LockedNote /> : null}
    </>
  );
}

function MenuTrigger({ path, pending }: { path: string; pending: boolean }) {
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
  action,
  locked,
  ...props
}: Props & { action: Action; locked: boolean }) {
  return (
    <DropdownMenu>
      <MenuTrigger path={props.checkout.path} pending={action.pending} />
      <DropdownMenuContent align="end" className="w-72">
        {props.menuItems}
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          {props.checkout.kind === "worktree" ? (
            <RemoveItem
              action={action}
              locked={locked}
              blocked={props.blocked}
            />
          ) : null}
          <DropdownMenuItem
            onClick={() => action.setStep({ kind: "unregister" })}
          >
            <UnlinkIcon aria-hidden="true" />
            Unregister checkout
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Removal is one action: Remove confirms (Shift skips that), and only when
 * Git keeps the worktree for its local work does the same dialog offer
 * Force remove, with its own confirmation. Failures arrive as toasts, so the
 * tree never moves under the pointer.
 */
export function CheckoutActions(props: Props) {
  const action = useCheckoutAction(props);

  const locked =
    props.observation !== null &&
    "locked" in props.observation &&
    props.observation.locked === true;

  return (
    <>
      <CheckoutMenu {...props} action={action} locked={locked} />
      <StepDialog {...props} action={action} />
    </>
  );
}
