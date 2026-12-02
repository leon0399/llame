"use client";

import { useState } from "react";
import { CheckIcon, CopyIcon, GitBranchIcon } from "lucide-react";
import { Badge } from "@workspace/ui/components/badge";
import { Button } from "@workspace/ui/components/button";
import { toast } from "@workspace/ui/components/sonner";
import type { CheckoutWorktreeTreeResponse } from "@/lib/api/generated/models";
import { copyText } from "@/lib/clipboard";

export type CheckoutObservation =
  CheckoutWorktreeTreeResponse["entries"][number]["observation"];

const STATES = {
  directory_missing: "Directory missing",
  git_registration_missing: "Git registration missing",
  permission_denied: "Inspection denied",
  unknown: "Observation unavailable",
};

function CommitCopy({ head }: { head: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <Button
      variant="ghost"
      size="xs"
      aria-label="Copy full commit"
      onClick={async () => {
        const success = await copyText(head);
        setCopied(success);

        if (!success) toast.error("Couldn't copy the commit.");
      }}
    >
      <code>{head.slice(0, 12)}</code>
      {copied ? (
        <CheckIcon data-icon="inline-end" />
      ) : (
        <CopyIcon data-icon="inline-end" />
      )}
    </Button>
  );
}

function ObservedReference({
  observation,
}: {
  observation: CheckoutObservation;
}) {
  if (
    observation.state !== "observed" &&
    observation.state !== "directory_missing"
  )
    return null;

  return (
    <>
      <span className="inline-flex min-w-0 max-w-40 items-center gap-1">
        <GitBranchIcon
          className="size-3 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <code
          className="truncate"
          title={observation.branch ?? "Detached HEAD"}
        >
          {observation.branch ?? "Detached HEAD"}
        </code>
      </span>
      {observation.head === null ? (
        <Badge variant="outline">No commit yet</Badge>
      ) : (
        <CommitCopy key={observation.head} head={observation.head} />
      )}
    </>
  );
}

/** References come exclusively from authorized daemon observations. */
export function CheckoutObservationView({
  observation,
}: {
  observation: CheckoutObservation | null;
}) {
  if (observation === null)
    return (
      <span className="inline-flex h-6 items-center text-xs text-muted-foreground">
        No live ref
      </span>
    );

  return (
    <span className="flex min-h-6 min-w-0 flex-wrap items-center gap-2 text-xs">
      {observation.state === "observed" ? null : (
        <span className="text-muted-foreground">
          {STATES[observation.state]}
        </span>
      )}
      <ObservedReference observation={observation} />
      {"locked" in observation && observation.locked ? (
        <Badge variant="outline">Locked</Badge>
      ) : null}
      {"prunable" in observation && observation.prunable ? (
        <Badge variant="outline">Prunable</Badge>
      ) : null}
    </span>
  );
}
