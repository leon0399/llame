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
import { ForceRefusalScope } from "./checkout-actions";
import { IconButtonTooltip } from "@/components/icon-button-tooltip";
import { RelativeTime } from "@/components/relative-time";
import { CheckoutRowLayout, RegisteredCheckoutRow } from "./checkout-row";
import {
  CheckoutRef,
  CheckoutStateWords,
  StatusWord,
} from "./checkout-observation";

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
      words={
        <>
          <StatusWord icon={EyeIcon}>Discovered</StatusWord>
          <CheckoutStateWords observation={entry.observation} />
        </>
      }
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

/** What limits the rows below: when Git was last read, and why the read
 *  is old, partial or missing. */
function inventoryState(query: InventoryQuery) {
  const snapshot = inventorySnapshot(query.data);
  const offline = query.fetchStatus === "paused";
  const notes: Array<string> = [];

  if (offline) notes.push("Offline, showing registered checkouts");
  else if (query.data !== undefined && query.data.state !== "observed")
    notes.push(
      // With nothing observed yet, say first that the list below is only
      // the stored registrations.
      ...(snapshot === null ? ["Current worktrees unavailable"] : []),
      query.data.message,
    );

  if (snapshot !== null && !snapshot.complete)
    notes.push("Some worktrees unavailable");

  return {
    observedAt: snapshot?.observedAt ?? null,
    historical:
      query.isFetching || query.data?.state === "unavailable" || offline,
    notes,
    warn: notes.length > 0,
  };
}

function StatusText({ query }: { query: InventoryQuery }) {
  const state = inventoryState(query);

  const observed =
    state.observedAt === null ? null : new Date(state.observedAt);

  const verb = state.historical ? "Last observed" : "Observed";

  if (query.isPending && state.notes.length === 0)
    return <span className="min-w-0 flex-1 truncate">Reading worktrees</span>;

  const full = [
    observed === null ? null : `${verb} ${observed.toLocaleString()}`,
    ...state.notes,
  ]
    .filter((part) => part !== null)
    .join(" · ");

  return (
    <>
      {state.warn ? (
        <CircleAlertIcon className="size-3 shrink-0" aria-hidden="true" />
      ) : null}
      <span className="min-w-0 flex-1 truncate" title={full}>
        {state.observedAt === null ? null : (
          <span>
            {verb} <RelativeTime date={state.observedAt} />
          </span>
        )}
        {state.notes.map((note, index) => (
          <Fragment key={note}>
            {index === 0 && state.observedAt === null ? null : " · "}
            <span>{note}</span>
          </Fragment>
        ))}
      </span>
    </>
  );
}

/** One quiet line that never wraps, not an alert: an unreadable inventory is
 *  a state the rows already account for. The full text is its tooltip. */
function InventoryStatus({ query }: { query: InventoryQuery }) {
  const client = useQueryClient();

  const refresh = () => {
    void client.invalidateQueries({ queryKey: checkoutQueryKeys.lists() });
    void query.refetch();
  };

  return (
    <div className="flex min-h-8 min-w-0 items-center gap-1.5 pl-2 text-xs whitespace-nowrap text-muted-foreground">
      <StatusText query={query} />
      <IconButtonTooltip
        label="Refresh"
        size="icon-xs"
        disabled={query.isFetching}
        onClick={refresh}
      >
        <RefreshCwIcon
          className={
            query.isFetching ? "animate-spin motion-reduce:animate-none" : ""
          }
        />
      </IconButtonTooltip>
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
          worktrees: visibleRows.map((row) => row.path),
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
      // Once open, the children say how many there are.
      count={disclosure.open ? undefined : disclosure.worktrees.length}
      worktrees={disclosure.worktrees}
      leading={<TreeToggle {...disclosure} />}
    />
  );
}

type ToggleProps = {
  open: boolean;
  onToggle: () => void;
  /** Locators of the registered worktrees under this main checkout. */
  worktrees: ReadonlyArray<string>;
  path: string;
  controls: string;
};

function TreeToggle({ open, onToggle, path, controls }: ToggleProps) {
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
      <ForceRefusalScope>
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
              worktrees: rows.map((row) => row.path),
              path: main.path,
              controls: childrenId,
            }}
          />
        )}
      </ForceRefusalScope>
    </li>
  );
}
