import { LightbulbIcon } from "lucide-react";

import { cn } from "@workspace/ui/lib/utils";

/**
 * Tip carries one optional piece of advice beside the content it improves,
 * such as a shortcut that skips the dialog it sits in. Put `Kbd` inside for
 * keys. It is a full-width inset note, so it belongs in a body (in a dialog,
 * between the header and the footer), never in a row of actions: text of any
 * length wraps inside it, and a word longer than the line breaks.
 *
 * @summary for an optional hint, such as a shortcut, in a dialog or panel body
 */
function Tip({ className, children, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="tip"
      role="note"
      className={cn(
        "flex items-start gap-2 rounded-lg bg-muted/50 px-3 py-2 text-left text-xs/5 wrap-break-word text-muted-foreground [&_[data-slot=kbd]]:h-4 [&_[data-slot=kbd]]:min-w-4 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-info",
        className,
      )}
      {...props}
    >
      <LightbulbIcon aria-hidden="true" />
      <span className="min-w-0">
        <span className="font-medium text-foreground">Tip:</span> {children}
      </span>
    </p>
  );
}

export { Tip };
