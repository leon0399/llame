"use client";

import { useRef, type ReactNode } from "react";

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

/**
 * Shared destructive-confirmation dialog, factored out of
 * app-sidebar/chat-item-dialogs.tsx's DeleteChatDialog and
 * chat-list-sidebar/project-dialogs.tsx's DeleteProjectDialog — both were the
 * same AlertDialog shape with only copy and the confirm action differing.
 * Chat's extra "navigate away first if deleting the active chat" behavior
 * stays in that wrapper's own onConfirm, not here.
 */
type ConfirmDeleteDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  onConfirm: () => void;
  /** Disables only the confirm action, for a condition that now forbids it. */
  confirmDisabled?: boolean;
  isPending?: boolean;
};

/** Escape and the backdrop follow the disabled Cancel: a pending mutation
 *  keeps the dialog open until it settles. */
export function ConfirmDeleteDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = "Delete",
  onConfirm,
  confirmDisabled = false,
  isPending = false,
}: ConfirmDeleteDialogProps) {
  const cancel = useRef<HTMLButtonElement>(null);

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => (next || !isPending) && onOpenChange(next)}
    >
      <AlertDialogContent initialFocus={cancel}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancel} disabled={isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            // preventDefault: Radix's AlertDialogAction closes the dialog on
            // click by default, which would make isPending invisible and
            // close over a failed mutation. Stay open — both consumers close
            // via their mutation's onSuccess (same pattern the org-units
            // dialogs established).
            onClick={(event) => {
              event.preventDefault();
              onConfirm();
            }}
            disabled={isPending || confirmDisabled}
            variant="destructive"
          >
            {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
