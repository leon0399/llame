"use client";

import * as React from "react";
import { FolderPlusIcon } from "lucide-react";
import { useRegisterCheckout } from "@/lib/services/checkouts/mutations";
import { repositoryFailureMessage } from "@/lib/services/repositories/failure";
import {
  DraftFailure,
  DraftField,
  DraftFloat,
  DraftLines,
} from "@/app/(app)/(chat)/projects/[id]/project-repository-draft-row";

const ROW_ICON = "mt-0.5 size-4 shrink-0 text-muted-foreground";

function useNewCheckout(repositoryId: string | undefined, onDone: () => void) {
  const register = useRegisterCheckout();
  const [failure, setFailure] = React.useState<string | null>(null);

  const submit = (path: string) => {
    if (path === "" || register.isPending) return;
    setFailure(null);
    register.mutate(
      { path, repositoryId },
      {
        onSuccess: onDone,
        onError: (error) =>
          setFailure(
            repositoryFailureMessage(error, "Couldn't add the checkout."),
          ),
      },
    );
  };

  return { submit, failure, pending: register.isPending };
}

const DRAFT_CHECKOUT_ICON = <FolderPlusIcon aria-hidden className={ROW_ICON} />;

/** The row the section's `+` adds, the same draft the panel's repository
 *  list uses: Enter registers the path, Escape or an empty blur discards it. */
export function DraftCheckoutRow({
  repositoryId,
  onClose,
}: {
  repositoryId?: string;
  onClose: () => void;
}) {
  const checkout = useNewCheckout(repositoryId, onClose);
  const [path, setPath] = React.useState("");
  const trimmed = path.trim();

  return (
    <li className="relative">
      <DraftLines
        icon={DRAFT_CHECKOUT_ICON}
        status={
          trimmed === ""
            ? "Paste the path to another clone"
            : "Enter registers this clone"
        }
      >
        <DraftField
          query={path}
          onQueryChange={setPath}
          onCancel={onClose}
          cancelOnBlur={trimmed === "" && !checkout.pending}
          onEnter={() => checkout.submit(trimmed)}
          placeholder="Path to a clone"
          label="Add checkout"
          monospace
        />
      </DraftLines>
      {checkout.failure === null ? null : (
        <DraftFloat>
          <DraftFailure message={checkout.failure} />
        </DraftFloat>
      )}
    </li>
  );
}
