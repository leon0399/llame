"use client";

import { useState } from "react";

import { ChevronDownIcon, ChevronRightIcon, LayersIcon } from "lucide-react";
import { formatDistanceToNowStrict } from "date-fns";

import { Separator } from "@workspace/ui/components/separator";
import { cn } from "@workspace/ui/lib/utils";
import type { Compaction } from "@/lib/services/chat/history";
import {
  modelDisplayName,
  type AvailableModel,
} from "@/lib/services/models/queries";

// Matches the design file's own `fmtTokens` formatting convention exactly
// (double-sidebar design file: 1.5k, 2.3M — lowercase "k", trailing ".0"
// trimmed).
function formatTokenCount(value: number): string {
  const rounded = Math.round(value);

  if (rounded >= 1_000_000) {
    return `${trimTrailingZero((rounded / 1_000_000).toFixed(1))}M`;
  }

  if (rounded >= 1000) {
    return `${trimTrailingZero((rounded / 1000).toFixed(1))}k`;
  }

  return String(rounded);
}

function trimTrailingZero(value: string): string {
  return value.replace(/\.0$/, "");
}

function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** The chip's and the expanded card's meta strings — the card falls back to
 *  a relative timestamp when token stats aren't available (see the component
 *  doc). Split out as a pure derivation from the markup that renders it. */
function deriveCompactionMeta(
  { absorbedMessageCount, stats }: Compaction,
  relativeTime: string,
  models: ReadonlyArray<AvailableModel> | undefined,
) {
  const hasTokenStats =
    stats.beforeTokens !== null && stats.afterTokens !== null;

  const chipMeta = (() => {
    const messageCount = pluralize(absorbedMessageCount, "message");

    if (!hasTokenStats) return messageCount;
    // Non-null assertions guarded by hasTokenStats above.
    const saved = stats.beforeTokens! - stats.afterTokens!;

    return `${messageCount} · saved ${formatTokenCount(saved)} tokens`;
  })();

  const cardMeta = hasTokenStats
    ? `${formatTokenCount(stats.beforeTokens!)} → ${formatTokenCount(stats.afterTokens!)} tokens${
        stats.modelId ? ` · ${modelDisplayName(stats.modelId, models)}` : ""
      }`
    : relativeTime;

  return { chipMeta, cardMeta };
}

/** The chevron's two states share one size/ink; the icons are rendered inline
 *  rather than through a `const Icon = …` alias — an alias by that name reads
 *  as a design-system component to the linter. */
const CHEVRON_CLASS = "size-3.75 text-muted-foreground";

/** The collapsed pill chip + its toggle — split out from
 *  `CompactionBoundary` so that component composes only state and layout. */
function CompactionChevron({ open }: { open: boolean }) {
  return open ? (
    <ChevronDownIcon aria-hidden="true" className={CHEVRON_CLASS} />
  ) : (
    <ChevronRightIcon aria-hidden="true" className={CHEVRON_CLASS} />
  );
}

function CompactionChip({
  open,
  onToggle,
  chipMeta,
}: {
  open: boolean;
  onToggle: () => void;
  chipMeta: string;
}) {
  return (
    <div className="flex items-center gap-3">
      <Separator className="flex-1" />
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className={cn(
          "inline-flex min-w-0 flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-full border border-border",
          "bg-background px-3 py-1.5 text-foreground shadow-xs transition-colors",
          "hover:bg-accent",
        )}
      >
        <LayersIcon
          aria-hidden="true"
          className="size-3.75 text-muted-foreground"
        />
        <span className="text-sm font-medium">Context compacted</span>
        <span className="text-xs text-muted-foreground">{chipMeta}</span>
        <CompactionChevron open={open} />
      </button>
      <Separator className="flex-1" />
    </div>
  );
}

/** The expanded result card — read-only, plaintext summary (see the
 *  component doc on why it must never render as markdown). */
function CompactionResultCard({
  summary,
  focus,
  cardMeta,
}: {
  summary: string;
  focus: string | null;
  cardMeta: string;
}) {
  return (
    <div className="mt-2.5 overflow-hidden rounded-xl border border-border bg-card shadow-sm">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3.5 py-2.5">
        <span className="text-sm font-semibold">Compaction result</span>
        <span className="ml-auto font-mono text-xs wrap-anywhere text-muted-foreground">
          {cardMeta}
        </span>
      </div>
      <div className="px-3.5 py-3 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap">
        {summary}
      </div>
      {focus !== null && (
        <div className="px-3.5 pb-3 text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap text-muted-foreground">
          <span className="font-medium text-foreground">Focus:</span> {focus}
        </div>
      )}
      <div className="px-3.5 pb-3 text-xs leading-relaxed text-muted-foreground">
        This summary replaces the compacted messages in the model&apos;s
        context. The full transcript is preserved and still searchable — nothing
        is hidden.
      </div>
    </div>
  );
}

/**
 * Marks where a long chat was checkpointed (#57): messages above are folded
 * into a summary for the MODEL's context (they stay fully visible here — this
 * only explains the model's view). Matches Leo's design spec (the "Trip to
 * Lisbon" chat in the double-sidebar design file): a horizontal rule
 * interrupted by a centered pill chip (icon + "Context compacted" + a
 * chevron), which toggles an INLINE result card below it — not a modal.
 *
 * `absorbedMessageCount` is the API-computed count from the checkpoint row's
 * boundary interval. Token counts/model come from that row's persisted usage
 * and fall back to a relative timestamp when absent.
 *
 * Read-only; the summary is the owner's own data, rendered PLAINTEXT
 * (`whitespace-pre-wrap`, no markdown) — it can carry content a future
 * public-share view would need to strip, so it must never become a markdown
 * beacon even though this endpoint itself is owner-scoped only.
 */
export function CompactionBoundary({
  compaction,
  models,
}: {
  compaction: Compaction;
  models?: ReadonlyArray<AvailableModel>;
}) {
  const [open, setOpen] = useState(false);

  const relativeTime = formatDistanceToNowStrict(
    new Date(compaction.createdAt),
    { addSuffix: true },
  );

  const { chipMeta, cardMeta } = deriveCompactionMeta(
    compaction,
    relativeTime,
    models,
  );

  return (
    <div className="w-full">
      <CompactionChip
        open={open}
        onToggle={() => setOpen((current) => !current)}
        chipMeta={chipMeta}
      />
      {open && (
        <CompactionResultCard
          summary={compaction.summary}
          focus={compaction.focus ?? null}
          cardMeta={cardMeta}
        />
      )}
    </div>
  );
}
