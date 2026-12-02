"use client";

import type { CheckoutWorktreeTreeResponse } from "@/lib/api/generated/models";

export type CheckoutObservation =
  CheckoutWorktreeTreeResponse["entries"][number]["observation"];

const STATES = {
  directory_missing: "Folder no longer exists",
  git_registration_missing: "Git no longer lists this worktree",
  permission_denied: "Host policy denies access",
  unknown: "Could not inspect this folder",
};

/** A short, non-interactive reference. Copying lives in the row's single copy menu. */
export function CheckoutObservationView({
  observation,
}: {
  observation: CheckoutObservation | null;
}) {
  if (
    observation?.state !== "observed" &&
    observation?.state !== "directory_missing"
  )
    return (
      <span className="inline-flex min-h-6 min-w-0 items-center truncate text-xs text-muted-foreground">
        Git details unavailable
      </span>
    );

  return (
    <span className="flex min-h-6 min-w-0 items-center gap-2 whitespace-nowrap text-xs">
      <span className="shrink-0 text-muted-foreground">
        {observation.branch === null ? "No branch" : "Branch"}
      </span>
      {observation.branch === null ? null : (
        <code className="min-w-0 flex-1 truncate" title={observation.branch}>
          {observation.branch}
        </code>
      )}
      {observation.head === null ? (
        <span className="shrink-0 text-muted-foreground">No commits yet</span>
      ) : (
        <code
          className="shrink-0 text-muted-foreground"
          title={observation.head}
        >
          {observation.head.slice(0, 7)}
        </code>
      )}
    </span>
  );
}

/** Explain the actual problem; raw prune eligibility is not a useful owner-facing state. */
export function CheckoutObservationStatus({
  observation,
}: {
  observation: CheckoutObservation | null;
}) {
  if (observation === null) return null;

  const reason =
    observation.state === "observed" ? null : STATES[observation.state];

  const locked = "locked" in observation && observation.locked;

  if (reason === null && !locked) return null;

  return (
    <p className="text-xs text-muted-foreground">
      {reason}
      {reason !== null && locked ? ". " : ""}
      {locked ? "Protected by a Git worktree lock" : null}
    </p>
  );
}
