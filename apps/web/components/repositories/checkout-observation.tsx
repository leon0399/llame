"use client";

import { useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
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

/** References come exclusively from authorized daemon observations. */
export function CheckoutObservationView({
  observation,
}: {
  observation: CheckoutObservation | null;
}) {
  if (observation === null) return <span>No live observation</span>;

  const hasRef =
    observation.state === "observed" ||
    observation.state === "directory_missing";

  return (
    <span className="flex flex-wrap items-center gap-1">
      {observation.state === "observed" ? null : (
        <span>{STATES[observation.state]}</span>
      )}
      {hasRef ? (
        <>
          <span>{observation.branch ?? "Detached HEAD"}</span>
          {observation.head === null ? (
            <Badge variant="outline">No commit yet</Badge>
          ) : (
            <CommitCopy key={observation.head} head={observation.head} />
          )}
        </>
      ) : null}
      {"locked" in observation && observation.locked ? (
        <Badge variant="outline">Locked</Badge>
      ) : null}
      {"prunable" in observation && observation.prunable ? (
        <Badge variant="outline">Prunable</Badge>
      ) : null}
    </span>
  );
}
