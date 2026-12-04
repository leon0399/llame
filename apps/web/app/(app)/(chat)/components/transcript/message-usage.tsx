"use client";

/**
 * Per-turn usage/cost/model for an assistant message — matches Leo's
 * authoritative design (the telemetry hover card in
 * `stead-double-sidebar.dc.html`'s `.tel-hc` / `.tel-badge` / `.tel-pop`
 * markup): a terse `font-mono` badge ("model · total time") that reveals a
 * 3-column breakdown (Performance / Tokens / Cost & model) on hover/focus.
 * Scoped to the PER-MESSAGE card only — the design also shows a separate
 * right-hand sidebar context-window gauge, deliberately out of scope here.
 *
 * The data is the persisted turn telemetry, carried on `message.metadata.usage`
 * both live (a run-bridge message-metadata chunk) and from history — a single
 * render path serves both. BYOK cost transparency (#91/telemetry); the model
 * that produced each reply is the display half of #145's deferred model
 * attribution (the model id is already persisted per-turn, this is client-only).
 *
 * Uses `HoverCard`, not `Tooltip`: this is rich, structured content (a
 * 3-column table), which is exactly what HoverCard is for and what Tooltip's
 * ARIA role is not (a tooltip should be brief, supplementary text). It also
 * ships the popover-surfaced card treatment DESIGN.md specifies for these
 * overlays out of the box (bg-popover/border/shadow-md) with no arrow —
 * Tooltip's own Arrow element stayed `bg-foreground` even after overriding
 * the content's background, producing a mismatched dark diamond glued to a
 * light card.
 *
 * The Performance column is complete as of #155: "Total" is the attempt's
 * `latencyMs`, "First token" the time from the stream's start to its first
 * streamed output delta, "Speed" the output-token throughput over the
 * generation window that follows it, and "Chunks" how many streamed output
 * deltas delivered the turn. A metric the turn has no value for — a turn
 * recorded before this capture, or an attempt that streamed no output — shows
 * "—", the way the Tokens section reports an unrecorded count.
 */

import { InfoIcon } from "lucide-react";

import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@workspace/ui/components/hover-card";
import { cn } from "@workspace/ui/lib/utils";

import type { AvailableModel } from "@/lib/services/models/queries";
import {
  buildUsageLine,
  parseTurnUsage,
  type UsageLine,
  type UsageSection,
} from "./message-usage-line";

// nearest quarter step). `h-6` is the `xs` Button's height, so the badge
// lines up with the message actions it shares a row with.
const badgeTypographyClassName =
  "text-muted-foreground inline-flex h-6 w-fit items-center gap-1.25 rounded-md px-1.75 font-mono text-xs";

/** One Performance/Tokens/Cost & model column of the hover card's breakdown. */
function UsageSectionColumn({ section }: { section: UsageSection }) {
  return (
    <div className="flex min-w-28 flex-col gap-1.25">
      <div className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
        {section.header}
      </div>
      {section.rows.map((row) => (
        <div
          key={row.label}
          className={cn(
            "flex items-center justify-between gap-4.5 text-xs",
            // Subset and qualifier rows sit beneath the row they qualify:
            // cached input and cache writes beneath Input, reasoning beneath
            // Output, effort and permission mode beneath Model.
            (row.label === "of which cached" ||
              row.label === "of which cache write" ||
              row.label === "of which reasoning" ||
              row.label === "at effort" ||
              row.label === "permission mode") &&
              "pl-3.5",
          )}
        >
          <span className="text-muted-foreground">{row.label}</span>
          <b
            className={cn(
              "font-mono font-medium",
              row.label === "Notional cost"
                ? "text-muted-foreground line-through"
                : "text-foreground",
            )}
          >
            {row.value}
            {row.label === "Notional cost" ? (
              <span className="sr-only">, not billed</span>
            ) : null}
          </b>
        </div>
      ))}
    </div>
  );
}

/** The hover card's per-section columns, side by side on one row. */
function UsageBreakdown({ sections }: { sections: Array<UsageSection> }) {
  return (
    <div className="flex flex-nowrap gap-7.5">
      {sections.map((section) => (
        <UsageSectionColumn key={section.header} section={section} />
      ))}
    </div>
  );
}

function UsageTrigger({ text }: { text: string }) {
  // delay=0/closeDelay=0 (on the trigger, per Base UI): this is a
  // data-disclosure hover, not a "sneak peek" — reveal immediately,
  // matching the design's plain CSS `:hover` (no delay).
  return (
    <HoverCardTrigger
      delay={0}
      closeDelay={0}
      render={
        <button
          type="button"
          aria-label={`Message usage: ${text}`}
          className={cn(
            badgeTypographyClassName,
            "cursor-default transition-colors hover:bg-accent hover:text-foreground",
          )}
        />
      }
    >
      <span className="text-trim-cap">{text}</span>
      <InfoIcon size={12} className="opacity-70" />
    </HoverCardTrigger>
  );
}

function UsageHoverContent({ line }: { line: UsageLine }) {
  // HoverCardContent already ships the popover-surfaced card treatment
  // DESIGN.md specifies for these overlays (bg-popover, border,
  // shadow-md, no arrow) — just widen it past the default w-64 for
  // this card's 3-column table layout. The primitive's own p-2.5 is
  // the padding; the column gap belongs on the plain row below it.
  return (
    <HoverCardContent side="top" align="start" className="w-fit max-w-none">
      <div className="flex flex-col gap-2.5">
        <UsageBreakdown sections={line.sections} />
        {line.incompleteNotice ? (
          <p className="text-xs text-muted-foreground">
            {line.incompleteNotice}
          </p>
        ) : null}
      </div>
    </HoverCardContent>
  );
}

export function MessageUsage({
  metadata,
  models,
}: {
  metadata: unknown;
  models?: ReadonlyArray<AvailableModel>;
}) {
  const line = buildUsageLine(parseTurnUsage(metadata), models);

  // `sections` is never empty once `text` is non-null: a known model always
  // contributes at least a "Model" row, while token-only legacy and cost-only
  // incomplete badges carry their own breakdown rows for the hover card.
  if (!line) return null;

  return (
    <HoverCard>
      <UsageTrigger text={line.text} />
      <UsageHoverContent line={line} />
    </HoverCard>
  );
}
