"use client";

import type { ReactNode } from "react";
import {
  CircleSlashIcon,
  FolderXIcon,
  GitBranchIcon,
  LockIcon,
  ShieldOffIcon,
  type LucideIcon,
} from "lucide-react";
import type { CheckoutWorktreeTreeResponse } from "@/lib/api/generated/models";

export type CheckoutObservation =
  CheckoutWorktreeTreeResponse["entries"][number]["observation"];

const STATES: Record<
  Exclude<CheckoutObservation["state"], "observed">,
  { label: string; icon: LucideIcon }
> = {
  directory_missing: { label: "Folder missing", icon: FolderXIcon },
  git_registration_missing: { label: "Not listed by Git", icon: FolderXIcon },
  permission_denied: { label: "Access denied", icon: ShieldOffIcon },
  unknown: { label: "Could not inspect", icon: CircleSlashIcon },
};

/** A small Slate word for a row's state: text, never a colored badge. */
export function StatusWord({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title?: string;
  children: ReactNode;
}) {
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
      title={title}
    >
      <Icon className="size-3" aria-hidden="true" />
      {children}
    </span>
  );
}

/** The live branch and short commit; nothing until Git has been observed. */
export function CheckoutRef({
  observation,
}: {
  observation: CheckoutObservation | null;
}) {
  if (
    observation?.state !== "observed" &&
    observation?.state !== "directory_missing"
  )
    return null;

  const { branch, head } = observation;

  return (
    <span className="flex min-w-0 items-center gap-1.5 overflow-hidden">
      <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
      <span className="sr-only">Branch</span>
      {branch === null ? (
        <span className="shrink-0">Detached</span>
      ) : (
        <code className="min-w-0 truncate text-foreground" title={branch}>
          {branch}
        </code>
      )}
      {head === null ? (
        <span className="shrink-0">No commits yet</span>
      ) : (
        // The short hash is the first thing a narrow row drops; the branch
        // says more, and the copy menu still gives the full hash.
        <code className="hidden shrink-0 @sm:inline" title={head}>
          {head.slice(0, 7)}
        </code>
      )}
    </span>
  );
}

/** Why a row cannot be trusted as shown, beside its name. Raw prune
 *  eligibility is not an owner-facing state. */
export function CheckoutStateWords({
  observation,
}: {
  observation: CheckoutObservation | null;
}) {
  if (observation === null) return null;

  const state =
    observation.state === "observed" ? null : STATES[observation.state];

  const locked = "locked" in observation && observation.locked;

  return (
    <>
      {state === null ? null : (
        <StatusWord icon={state.icon}>{state.label}</StatusWord>
      )}
      {locked ? (
        <StatusWord icon={LockIcon} title="Protected by a Git worktree lock">
          Locked
        </StatusWord>
      ) : null}
    </>
  );
}
