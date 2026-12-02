"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon, ChevronRightIcon, RefreshCwIcon } from "lucide-react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@workspace/ui/components/alert";
import { Badge } from "@workspace/ui/components/badge";
import { Button } from "@workspace/ui/components/button";
import { Skeleton } from "@workspace/ui/components/skeleton";
import { CopyPathButton } from "@/components/copy-path-button";
import type {
  CheckoutResponse,
  CheckoutWorktreeOwnerMetadataResponse,
  CheckoutWorktreeTreeResponse,
  DiscoveredCheckoutWorktreeEntryResponse,
  RegisteredCheckoutWorktreeEntryResponse,
} from "@/lib/api/generated/models";
import { machinePathFromRoot } from "@/lib/services/machines/locator";
import { chatQueryKeys } from "@/lib/services/chat/queries";
import { useRegisterCheckout } from "@/lib/services/checkouts/mutations";
import {
  checkoutInventoryOptions,
  inventorySnapshot,
  inventoryBlocksRemoval,
  type CheckoutInventoryRead,
} from "@/lib/services/checkouts/inventory";
import { repositoryFailureMessage } from "@/lib/services/repositories/failure";
import { CheckoutActions } from "./checkout-actions";
import { CheckoutObservationView } from "./checkout-observation";

type Metadata = CheckoutWorktreeOwnerMetadataResponse;

type Observation = RegisteredCheckoutWorktreeEntryResponse["observation"];

type RowProps = {
  checkout: Metadata;
  observation: Observation | null;
  observedAt: string | null;
  blocked: boolean;
};

function ChatDetails({ checkout }: { checkout: Metadata }) {
  const client = useQueryClient();

  const ids = [
    ...new Set([
      ...checkout.chatIds,
      ...(checkout.leaseChatId === null ? [] : [checkout.leaseChatId]),
    ]),
  ];

  if (ids.length === 0) return null;

  return (
    <details>
      <summary>
        {ids.length} {ids.length === 1 ? "Chat" : "Chats"}
      </summary>
      <ul className="flex flex-col gap-1 pl-4">
        {ids.map((id) => (
          <li key={id}>
            <Link href={`/chat/${id}`} prefetch={false}>
              {client.getQueryData<{ title: string | null }>(
                chatQueryKeys.detail(id),
              )?.title ?? `Chat ${id.slice(0, 8)}`}
            </Link>
            {id === checkout.leaseChatId ? (
              <Badge variant="outline">Lease</Badge>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  );
}

function RegisteredRow({
  checkout,
  observation,
  observedAt,
  blocked,
}: RowProps) {
  const [failure, setFailure] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-1 py-1">
      <div className="flex min-w-0 items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <code className="truncate" title={checkout.path}>
            {machinePathFromRoot(checkout.path) ?? checkout.path}
          </code>
          <span className="text-xs text-muted-foreground">
            Machine {checkout.executorId} · {checkout.kind}
          </span>
          <CheckoutObservationView observation={observation} />
          <ChatDetails checkout={checkout} />
        </div>
        <CopyPathButton
          location={checkout.path}
          trigger={<Button variant="ghost" size="icon-sm" />}
        />
        <CheckoutActions
          checkout={checkout}
          observation={observation}
          observedAt={observedAt}
          blocked={blocked || observation?.state === "permission_denied"}
          onFailure={setFailure}
        />
      </div>
      {failure === null ? null : (
        <Alert variant="destructive">
          <AlertTitle>{failure}</AlertTitle>
        </Alert>
      )}
    </div>
  );
}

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
        size="xs"
        disabled={register.isPending}
        onClick={() => {
          setFailure(null);
          register.mutate(
            { path: entry.observation.path, repositoryId },
            { onError },
          );
        }}
      >
        Register checkout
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
    <div className="flex flex-col gap-1 py-1">
      <code className="truncate" title={props.entry.observation.path}>
        {props.entry.observation.path}
      </code>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">Discovered</Badge>
        <CheckoutObservationView observation={props.entry.observation} />
        <DiscoveryRegistration {...props} />
      </div>
    </div>
  );
}

type TreeChildrenProps = {
  rows: ReadonlyArray<CheckoutResponse>;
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
    <ul id={id} className="flex flex-col gap-2 pl-4">
      {rows.map((row) => (
        <li key={row.id}>
          <RegisteredRow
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

function InventoryToolbar({ query }: { query: InventoryQuery }) {
  const snapshot = inventorySnapshot(query.data);

  const historical =
    query.isFetching ||
    query.data?.state === "unavailable" ||
    query.fetchStatus === "paused";

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="ghost"
        size="xs"
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        <RefreshCwIcon data-icon="inline-start" />
        Refresh
      </Button>
      {snapshot === null ? null : (
        <span className="text-xs text-muted-foreground">
          {historical ? "Last observed" : "Observed"}{" "}
          {new Date(snapshot.observedAt).toLocaleString()}
        </span>
      )}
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

  const blocked = inventoryBlocksRemoval(query.data);

  return (
    <>
      <TreeToggle
        open
        onToggle={collapse}
        count={rows.length}
        path={main.path}
        controls={childrenId}
      />
      <RegisteredRow
        checkout={main}
        observation={snapshot?.main.observation ?? null}
        observedAt={snapshot?.observedAt ?? null}
        blocked={blocked}
      />
      <InventoryToolbar query={query} />
      <InventoryFeedback query={query} />
      <TreeChildren
        id={childrenId}
        rows={rows}
        snapshot={snapshot}
        blocked={blocked}
        repositoryId={main.repositoryId}
      />
    </>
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
      variant="ghost"
      size="sm"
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
      Worktrees{count === 0 ? "" : ` (${count} registered)`}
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
    <li className="flex flex-col gap-1">
      {open ? (
        <ExpandedCheckout
          main={main}
          rows={rows}
          collapse={() => setOpen(false)}
          childrenId={childrenId}
        />
      ) : (
        <>
          <TreeToggle
            open={false}
            onToggle={() => setOpen(true)}
            count={rows.length}
            path={main.path}
            controls={childrenId}
          />
          <RegisteredRow
            checkout={main}
            observation={null}
            observedAt={null}
            blocked={false}
          />
        </>
      )}
    </li>
  );
}
