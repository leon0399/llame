"use client";

import { Fragment, useId, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  EyeIcon,
  FolderSearchIcon,
  RefreshCwIcon,
} from "lucide-react";
import { Button } from "@workspace/ui/components/button";
import { Spinner } from "@workspace/ui/components/spinner";
import type {
  CheckoutResponse,
  CheckoutWorktreeOwnerMetadataResponse,
  CheckoutWorktreeTreeResponse,
  DiscoveredCheckoutWorktreeEntryResponse,
  RegisteredCheckoutWorktreeEntryResponse,
} from "@/lib/api/generated/models";
import { checkoutQueryKeys } from "@/lib/services/checkouts/queries";
import { useRegisterCheckout } from "@/lib/services/checkouts/mutations";
import {
  checkoutInventoryOptions,
  inventorySnapshot,
  inventoryBlocksRemoval,
  inventoryRegisteredChildren,
  type CheckoutInventoryRead,
} from "@/lib/services/checkouts/inventory";
import { repositoryFailureMessage } from "@/lib/services/repositories/failure";
import { CheckoutRowLayout, RegisteredCheckoutRow } from "./checkout-row";
import { CheckoutRef, StatusWord } from "./checkout-observation";

type Metadata = CheckoutWorktreeOwnerMetadataResponse;

type Observation = RegisteredCheckoutWorktreeEntryResponse["observation"];

type DiscoveryProps = {
  entry: DiscoveredCheckoutWorktreeEntryResponse;
  repositoryId: string;
};

function useDiscoveryRegistration(path: string, repositoryId: string) {
  const register = useRegisterCheckout();
  const [failure, setFailure] = useState<string | null>(null);

  const submit = () => {
    setFailure(null);
    register.mutate(
      { path, repositoryId },
      {
        onError: (error: Error) =>
          setFailure(
            repositoryFailureMessage(error, "Couldn't register the checkout."),
          ),
      },
    );
  };

  return { submit, failure, pending: register.isPending };
}

/** A worktree Git lists but the owner never registered. Registration is
 *  its only action; nothing can remove it before that succeeds. */
function DiscoveredRow({ entry, repositoryId }: DiscoveryProps) {
  const { path } = entry.observation;
  const registration = useDiscoveryRegistration(path, repositoryId);

  return (
    <CheckoutRowLayout
      label={`Discovered ${path}`}
      location={path}
      leading={
        <FolderSearchIcon
          className="size-4 text-muted-foreground"
          aria-hidden="true"
        />
      }
      words={<StatusWord icon={EyeIcon}>Discovered</StatusWord>}
      meta={<CheckoutRef observation={entry.observation} />}
      failure={registration.failure}
      controls={
        <Button
          variant="outline"
          size="sm"
          aria-label={`Register checkout ${path}`}
          disabled={registration.pending}
          onClick={registration.submit}
        >
          Register
        </Button>
      }
    />
  );
}

/** Live observations by registered checkout, and the discovered entries no
 *  registration already covers. */
function treeEntries(
  rows: ReadonlyArray<Metadata>,
  snapshot: CheckoutWorktreeTreeResponse | null,
) {
  const entries = snapshot?.entries ?? [];
  const knownPaths = new Set(rows.map((row) => row.path));

  const observations = new Map(
    entries.flatMap((entry) =>
      entry.kind === "registered"
        ? [[entry.checkout.id, entry.observation] as const]
        : [],
    ),
  );

  const discovered = entries.flatMap((entry) =>
    entry.kind === "discovered" && !knownPaths.has(entry.observation.path)
      ? [entry]
      : [],
  );

  return { observations, discovered };
}

type TreeChildrenProps = {
  rows: ReadonlyArray<Metadata>;
  snapshot: CheckoutWorktreeTreeResponse | null;
  blocked: boolean;
  repositoryId: string;
  status: ReactNode;
  id: string;
};

/** The branch under a main checkout: its inventory status first, since it
 *  qualifies every row below it, then registered and discovered worktrees.
 *  The guide line hangs from the disclosure's center. */
function TreeChildren({
  rows,
  snapshot,
  blocked,
  repositoryId,
  status,
  id,
}: TreeChildrenProps) {
  const { observations, discovered } = treeEntries(rows, snapshot);

  return (
    <div className="ml-4 flex flex-col border-l pl-2">
      {status}
      <ul id={id} className="flex flex-col">
        {rows.map((row) => (
          <li key={row.id}>
            <RegisteredCheckoutRow
              checkout={row}
              observation={observations.get(row.id) ?? null}
              observedAt={snapshot?.observedAt ?? null}
              blocked={blocked}
            />
          </li>
        ))}
        {discovered.map((entry) => (
          <li key={entry.observation.path}>
            <DiscoveredRow entry={entry} repositoryId={repositoryId} />
          </li>
        ))}
      </ul>
    </div>
  );
}

type InventoryQuery = ReturnType<typeof useQuery<CheckoutInventoryRead>>;

function observedLabel(observedAt: string, historical: boolean) {
  return `${historical ? "Last observed" : "Observed"} ${new Date(
    observedAt,
  ).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })}`;
}

/** What the status line says, as separate phrases: when Git was last read,
 *  and anything that limits what the rows below can show. */
function inventoryPhrases(query: InventoryQuery) {
  const snapshot = inventorySnapshot(query.data);
  const offline = query.fetchStatus === "paused";
  const phrases: Array<string> = [];

  if (query.isPending && !offline) return { phrases: [], warn: false };

  const historical =
    query.isFetching || query.data?.state === "unavailable" || offline;

  if (snapshot !== null)
    phrases.push(observedLabel(snapshot.observedAt, historical));

  if (offline) phrases.push("Offline, showing registered checkouts");
  else if (query.data !== undefined && query.data.state !== "observed")
    phrases.push(query.data.message);

  if (snapshot !== null && !snapshot.complete)
    phrases.push("Some worktrees unavailable");

  return { phrases, warn: query.data?.state !== "observed" || offline };
}

/** One quiet line, not an alert: an unreadable inventory is a state the
 *  rows already account for. Refresh sits at its end. */
function InventoryStatus({ query }: { query: InventoryQuery }) {
  const client = useQueryClient();
  const { phrases, warn } = inventoryPhrases(query);

  const refresh = () => {
    void client.invalidateQueries({ queryKey: checkoutQueryKeys.lists() });
    void query.refetch();
  };

  return (
    <div className="flex min-h-8 items-center gap-2 pl-2 text-xs text-muted-foreground">
      {query.isFetching ? (
        <Spinner className="size-3 shrink-0" />
      ) : warn ? (
        <CircleAlertIcon className="size-3 shrink-0" aria-hidden="true" />
      ) : null}
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5">
        {query.isPending && phrases.length === 0 ? (
          <span>Reading worktrees</span>
        ) : null}
        {phrases.map((phrase, index) => (
          <Fragment key={phrase}>
            {index === 0 ? null : <span aria-hidden="true">·</span>}
            <span>{phrase}</span>
          </Fragment>
        ))}
      </span>
      <Button
        variant="ghost"
        size="xs"
        disabled={query.isFetching}
        onClick={refresh}
      >
        <RefreshCwIcon data-icon="inline-start" />
        Refresh
      </Button>
    </div>
  );
}

type ExpandedProps = {
  main: CheckoutResponse;
  rows: ReadonlyArray<CheckoutResponse>;
  collapse: () => void;
  childrenId: string;
};

function ExpandedCheckout({ main, rows, collapse, childrenId }: ExpandedProps) {
  const query = useQuery(checkoutInventoryOptions(main.id));
  const snapshot = inventorySnapshot(query.data);

  const visibleRows = inventoryRegisteredChildren(query.data, rows);
  const blocked = inventoryBlocksRemoval(query.data);

  return (
    <>
      <MainCheckoutRow
        main={
          query.data?.state === "observed"
            ? query.data.snapshot.main.checkout
            : main
        }
        observation={snapshot?.main.observation ?? null}
        observedAt={snapshot?.observedAt ?? null}
        blocked={blocked}
        disclosure={{
          open: true,
          onToggle: collapse,
          count: visibleRows.length,
          path: main.path,
          controls: childrenId,
        }}
      />
      <TreeChildren
        id={childrenId}
        rows={visibleRows}
        snapshot={snapshot}
        blocked={blocked}
        repositoryId={main.repositoryId}
        status={<InventoryStatus query={query} />}
      />
    </>
  );
}

function MainCheckoutRow({
  main,
  observation,
  observedAt,
  blocked,
  disclosure,
}: {
  main: Metadata;
  observation: Observation | null;
  observedAt: string | null;
  blocked: boolean;
  disclosure: ToggleProps;
}) {
  return (
    <RegisteredCheckoutRow
      checkout={main}
      observation={observation}
      observedAt={observedAt}
      blocked={blocked}
      count={disclosure.count}
      leading={<TreeToggle {...disclosure} />}
    />
  );
}

type ToggleProps = {
  open: boolean;
  onToggle: () => void;
  count: number;
  path: string;
  controls: string;
};

function TreeToggle({ open, onToggle, count, path, controls }: ToggleProps) {
  return (
    <Button
      variant="disclosure"
      size="icon-sm"
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      aria-label={`${open ? "Collapse" : "Expand"} worktrees for ${path}`}
      onClick={onToggle}
    >
      {open ? (
        <ChevronDownIcon data-icon="inline-start" />
      ) : (
        <ChevronRightIcon data-icon="inline-start" />
      )}
      <span className="sr-only">{count} registered worktrees</span>
    </Button>
  );
}

/** Expansion owns the query observer; collapse cancels the last reader. */
export function CheckoutTree({
  main,
  checkouts,
}: {
  main: CheckoutResponse;
  checkouts: ReadonlyArray<CheckoutResponse>;
}) {
  const [open, setOpen] = useState(false);
  const childrenId = useId();
  const rows = checkouts.filter((row) => row.parentCheckoutId === main.id);

  return (
    <li className="@container flex min-w-0 flex-col">
      {open ? (
        <ExpandedCheckout
          main={main}
          rows={rows}
          collapse={() => setOpen(false)}
          childrenId={childrenId}
        />
      ) : (
        <MainCheckoutRow
          main={main}
          observation={null}
          observedAt={null}
          blocked={false}
          disclosure={{
            open: false,
            onToggle: () => setOpen(true),
            count: rows.length,
            path: main.path,
            controls: childrenId,
          }}
        />
      )}
    </li>
  );
}
