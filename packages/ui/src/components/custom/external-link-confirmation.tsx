"use client";

import { useMemo, useState } from "react";
import { defaultTranslations } from "streamdown";
import type {
  LinkSafetyConfig,
  LinkSafetyModalProps,
  StreamdownProps,
  StreamdownTranslations,
} from "streamdown";

import { Button } from "@workspace/ui/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog";

function CopyLinkButton({
  url,
  labels,
}: {
  url: string;
  labels: StreamdownTranslations;
}) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      // The URL remains selectable when clipboard access is blocked.
    }
  }

  return (
    <Button variant="outline" onClick={copy}>
      {copied ? labels.copied : labels.copyLink}
    </Button>
  );
}

function ExternalLinkConfirmation({
  isOpen,
  onClose,
  onConfirm,
  url,
  labels,
}: LinkSafetyModalProps & { labels: StreamdownTranslations }) {
  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{labels.openExternalLink}</DialogTitle>
          <DialogDescription>{labels.externalLinkWarning}</DialogDescription>
        </DialogHeader>
        <p className="max-h-32 overflow-auto rounded-md bg-muted p-3 font-mono wrap-anywhere">
          {url}
        </p>
        <DialogFooter>
          <CopyLinkButton url={url} labels={labels} />
          <DialogClose render={<Button onClick={onConfirm} />}>
            {labels.openLink}
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Keeps Streamdown's link confirmation outside paint-contained transcript rows. */
export function usePortaledLinkSafety(
  translations: StreamdownProps["translations"],
): LinkSafetyConfig {
  return useMemo(() => {
    const labels = { ...defaultTranslations, ...translations };

    return {
      enabled: true,
      renderModal: (props) => (
        <ExternalLinkConfirmation {...props} labels={labels} />
      ),
    };
  }, [translations]);
}
