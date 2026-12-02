"use client";

import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderGit2Icon,
  RefreshCwIcon,
} from "lucide-react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@workspace/ui/components/alert";
import { Button } from "@workspace/ui/components/button";
import { Skeleton } from "@workspace/ui/components/skeleton";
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
import { RegisteredCheckoutRow, CheckoutPathIdentity } from "./checkout-row";
import { CheckoutObservationView } from "./checkout-observation";

type Metadata = CheckoutWorktreeOwnerMetadataResponse;

type Observation = RegisteredCheckoutWorktreeEntryResponse["observation"];

type DiscoveryProps = {
  entry: DiscoveredCheckoutWorktreeEntryResponse;
  repositoryId: string;
};

function DiscoveryRegistration({ entry, repositoryId }: DiscoveryProps) {
  const register = useRegisterCheckout();
  const [failure, setFailure] = useState<string | null>(null);

  const onError = (error: Error) =>
    setFailure(
      repositoryFailureMessage(error, "Couldn't register the checkout."),
    );

  return (
    <>
      <Button
        variant="outline"
        aria-label={`Register checkout ${entry.observation.path}`}
        disabled={register.isPending}
        onClick={() => {
          setFailure(null);
          register.mutate(
            { path: entry.observation.path, repositoryId },
            { onError },
          );
        }}
      >
        Register
      </Button>
      {failure === null ? null : (
        <Alert variant="destructive">
          <AlertTitle>{failure}</AlertTitle>
        </Alert>
      )}
    </>
  );
}

function DiscoveredRow(props: DiscoveryProps) {
  return (
    <div className="flex min-w-0 items-start gap-3 py-3">
      <div className="mt-1 flex size-8 shrink-0 items-center justify-center">
        <FolderGit2Icon
          className="size-4 text-muted-foreground"
          aria-hidden="true"
        />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <CheckoutPathIdentity
          path={props.entry.observation.path}
          kind="discovered"
        />
        <CheckoutObservationView observation={props.entry.observation} />
      </div>
      <div className="shrink-0 pt-1">
        <DiscoveryRegistration {...props} />
      </div>
    </div>
  );
}

type TreeChildrenProps = {
  rows: ReadonlyArray<Metadata>;
  snapshot: CheckoutWorktreeTreeResponse | null;
  blocked: boolean;
  repositoryId: string;
  id: string;
};

function TreeChildren({
  rows,
  snapshot,
  blocked,
  repositoryId,
  id,
}: TreeChildrenProps) {
  const registered = new Map(
    snapshot?.entries
      .filter((entry) => entry.kind === "registered")
      .map((entry) => [entry.checkout.id, entry]) ?? [],
  );

  const knownPaths = new Set(rows.map((row) => row.path));

  const discovered =
    snapshot?.entries.filter(
      (entry) =>
        entry.kind === "discovered" && !knownPaths.has(entry.observation.path),
    ) ?? [];

  return (
    <ul id={id} className="ml-4 flex flex-col border-l pl-4">
      {rows.map((row) => (
        <li key={row.id}>
          <RegisteredCheckoutRow
            checkout={row}
            observation={registered.get(row.id)?.observation ?? null}
            observedAt={snapshot?.observedAt ?? null}
            blocked={blocked}
          />
        </li>
      ))}
      {discovered.map((entry) =>
        entry.kind === "discovered" ? (
          <li key={entry.observation.path}>
            <DiscoveredRow entry={entry} repositoryId={repositoryId} />
          </li>
        ) : null,
      )}
    </ul>
  );
}

type InventoryQuery = ReturnType<typeof useQuery<CheckoutInventoryRead>>;

function InventoryFeedback({ query }: { query: InventoryQuery }) {
  const snapshot = inventorySnapshot(query.data);

  return (
    <>
      {query.isPending ? <Skeleton className="h-8" /> : null}
      {query.data?.state === "observed" || query.data === undefined ? null : (
        <Alert>
          <AlertTitle>
            {snapshot === null
              ? "Current worktrees unavailable"
              : query.data.message}
          </AlertTitle>
          {snapshot === null ? (
            <AlertDescription>{query.data.message}</AlertDescription>
          ) : null}
        </Alert>
      )}
      {snapshot !== null && !snapshot.complete ? (
        <Alert>
          <AlertTitle>Some worktrees unavailable</AlertTitle>
        </Alert>
      ) : null}
      {query.fetchStatus === "paused" ? (
        <Alert>
          <AlertTitle>
            Offline. Showing registered checkouts and any last observation.
          </AlertTitle>
        </Alert>
      ) : null}
    </>
  );
}

function ObservationTime({
  snapshot,
  historical,
}: {
  snapshot: CheckoutWorktreeTreeResponse | null;
  historical: boolean;
}) {
  if (snapshot === null)
    return (
      <span className="text-xs text-muted-foreground">Live inspection</span>
    );

  const date = new Date(snapshot.observedAt);

  return (
    <time
      className="text-xs text-muted-foreground"
      dateTime={snapshot.observedAt}
      title={date.toLocaleString()}
    >
      {historical ? "Last observed" : "Observed"}{" "}
      {date.toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })}
    </time>
  );
}

function InventoryToolbar({ query }: { query: InventoryQuery }) {
  const client = useQueryClient();
  const snapshot = inventorySnapshot(query.data);

  const historical =
    query.isFetching ||
    query.data?.state === "unavailable" ||
    query.fetchStatus === "paused";

  const refresh = () => {
    void client.invalidateQueries({ queryKey: checkoutQueryKeys.lists() });
    void query.refetch();
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t py-2 pl-11">
      <ObservationTime snapshot={snapshot} historical={historical} />
      <Button
        variant="ghost"
        size="xs"
        disabled={query.isFetching}
        className="ml-auto"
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
      <div className="pl-11">
        <InventoryFeedback query={query} />
      </div>
      <TreeChildren
        id={childrenId}
        rows={visibleRows}
        snapshot={snapshot}
        blocked={blocked}
        repositoryId={main.repositoryId}
      />
      <InventoryToolbar query={query} />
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
      size="icon"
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
        <>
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
        </>
      )}
    </li>
  );
}
