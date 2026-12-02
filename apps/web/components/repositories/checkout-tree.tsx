"use client";

import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CircleAlertIcon,
  EyeIcon,
  FolderSearchIcon,
  HistoryIcon,
  RefreshCwIcon,
  WifiOffIcon,
} from "lucide-react";
import { Button } from "@workspace/ui/components/button";
import { toast } from "@workspace/ui/components/sonner";
import { Spinner } from "@workspace/ui/components/spinner";
import type {
  CheckoutResponse,
  CheckoutWorktreeOwnerMetadataResponse,
  CheckoutWorktreeTreeResponse,
  DiscoveredCheckoutWorktreeEntryResponse,
} from "@/lib/api/generated/models";
import { IconButtonTooltip } from "@/components/icon-button-tooltip";
import { RelativeTime } from "@/components/relative-time";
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
import {
  CheckoutRowLayout,
  RegisteredCheckoutRow,
  folderOf,
} from "./checkout-row";
import {
  CheckoutRef,
  CheckoutStateWords,
  StatusWord,
} from "./checkout-observation";

type Metadata = CheckoutWorktreeOwnerMetadataResponse;

type InventoryQuery = ReturnType<typeof useQuery<CheckoutInventoryRead>>;

function useDiscoveryRegistration(path: string, repositoryId: string) {
  const register = useRegisterCheckout();

  const submit = () =>
    register.mutate(
      { path, repositoryId },
      {
        onError: (error: Error) =>
          toast.error(
            repositoryFailureMessage(error, "Couldn't register the checkout."),
          ),
      },
    );

  return { submit, pending: register.isPending };
}

/** A worktree Git lists but the owner never registered. Registration is
 *  its only action; nothing can remove it before that succeeds. */
function DiscoveredRow({
  entry,
  repositoryId,
}: {
  entry: DiscoveredCheckoutWorktreeEntryResponse;
  repositoryId: string;
}) {
  const { path } = entry.observation;
  const folder = folderOf(path);
  const registration = useDiscoveryRegistration(path, repositoryId);

  return (
    <CheckoutRowLayout
      label={`Discovered ${path}`}
      icon={FolderSearchIcon}
      title={folder.name}
      hint={folder.path}
      meta={<CheckoutRef observation={entry.observation} />}
      words={
        <>
          <StatusWord icon={EyeIcon}>Discovered</StatusWord>
          <CheckoutStateWords observation={entry.observation} />
        </>
      }
      controls={
        <Button
          variant="outline"
          size="xs"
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

/** What limits the inventory shown, as one phrase and its icon. Partial,
 *  old and missing reads are states the registered rows account for. */
function readState(query: InventoryQuery) {
  if (query.fetchStatus === "paused")
    return {
      icon: WifiOffIcon,
      text: "Offline, showing registered checkouts",
    };

  const snapshot = inventorySnapshot(query.data);

  if (query.data !== undefined && query.data.state !== "observed")
    return snapshot === null
      ? {
          icon: CircleAlertIcon,
          text: `Current worktrees unavailable · ${query.data.message}`,
        }
      : {
          icon: HistoryIcon,
          text: query.data.message,
          since: snapshot.observedAt,
        };

  if (snapshot !== null && !snapshot.complete)
    return { icon: CircleAlertIcon, text: "Some worktrees unavailable" };

  return null;
}

/** The read's state on the main checkout's own line: it truncates there,
 *  with the whole phrase as its tooltip, instead of adding a line. */
function ReadStatus({ query }: { query: InventoryQuery }) {
  // A first read that is paused offline is pending too, but it will not
  // settle on its own; it says so instead of spinning.
  if (query.isPending && query.fetchStatus !== "paused")
    return <Spinner className="size-3 shrink-0" />;

  const state = readState(query);

  if (state === null) return null;

  const Glyph = state.icon;

  return (
    <span className="flex min-w-0 items-center gap-1" title={state.text}>
      <Glyph className="size-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">
        {state.since === undefined ? null : (
          <>
            Last observed <RelativeTime date={state.since} />
            {" · "}
          </>
        )}
        {state.text}
      </span>
    </span>
  );
}

/** The worktrees under a main checkout, indented beneath it. */
function WorktreeList({
  rows,
  observations,
  discovered,
  blocked,
  repositoryId,
}: ReturnType<typeof treeEntries> & {
  rows: ReadonlyArray<Metadata>;
  blocked: boolean;
  repositoryId: string;
}) {
  if (rows.length + discovered.length === 0) return null;

  return (
    <ul className="ml-2 flex flex-col border-l pl-4">
      {rows.map((row) => (
        <li key={row.id}>
          <RegisteredCheckoutRow
            checkout={row}
            observation={observations.get(row.id) ?? null}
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
  );
}

/**
 * One main checkout and the worktrees under it, read from one live
 * inventory when it mounts. Owners see branches at once; there is nothing
 * to expand. Unmounting cancels the last reader.
 */
export function CheckoutTree({
  main,
  checkouts,
}: {
  main: CheckoutResponse;
  checkouts: ReadonlyArray<CheckoutResponse>;
}) {
  const query = useQuery(checkoutInventoryOptions(main.id));
  const snapshot = inventorySnapshot(query.data);

  const rows = inventoryRegisteredChildren(
    query.data,
    checkouts.filter((row) => row.parentCheckoutId === main.id),
  );

  const blocked = inventoryBlocksRemoval(query.data);
  const { observations, discovered } = treeEntries(rows, snapshot);

  return (
    <li className="@container flex min-w-0 flex-col">
      <RegisteredCheckoutRow
        checkout={
          query.data?.state === "observed"
            ? query.data.snapshot.main.checkout
            : main
        }
        observation={snapshot?.main.observation ?? null}
        blocked={blocked}
        worktrees={rows.map((row) => row.path)}
        status={<ReadStatus query={query} />}
      />
      <WorktreeList
        rows={rows}
        observations={observations}
        discovered={discovered}
        blocked={blocked}
        repositoryId={main.repositoryId}
      />
    </li>
  );
}

/** The oldest observation bounds how current a whole card is. */
function oldestObservation(
  queries: ReadonlyArray<{ data: CheckoutInventoryRead | undefined }>,
) {
  return queries
    .flatMap((query) => {
      const snapshot = inventorySnapshot(query.data);

      return snapshot === null ? [] : [snapshot.observedAt];
    })
    .sort()[0];
}

/**
 * When the shown branches were read, and Refresh, once for a set of main
 * checkouts: a repository card or a Project's checkout section. It reads
 * the same cached inventories the trees show, so it adds no request.
 */
export function InventoryRefresh({
  mainIds,
}: {
  mainIds: ReadonlyArray<string>;
}) {
  const client = useQueryClient();

  const queries = useQueries({
    queries: mainIds.map((id) => checkoutInventoryOptions(id)),
  });

  if (mainIds.length === 0) return null;

  const oldest = oldestObservation(queries);
  const fetching = queries.some((query) => query.isFetching);

  const refresh = () => {
    void client.invalidateQueries({ queryKey: checkoutQueryKeys.lists() });

    for (const query of queries) void query.refetch();
  };

  return (
    <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
      {oldest === undefined ? null : (
        <span title={new Date(oldest).toLocaleString()}>
          Updated <RelativeTime date={oldest} />
        </span>
      )}
      <IconButtonTooltip
        label="Refresh"
        size="icon-xs"
        disabled={fetching}
        onClick={refresh}
      >
        <RefreshCwIcon
          className={
            fetching ? "animate-spin motion-reduce:animate-none" : undefined
          }
        />
      </IconButtonTooltip>
    </span>
  );
}
