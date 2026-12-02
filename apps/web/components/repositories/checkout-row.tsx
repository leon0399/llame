"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronRightIcon, FolderGit2Icon, MonitorIcon } from "lucide-react";
import { Alert, AlertTitle } from "@workspace/ui/components/alert";
import { Badge } from "@workspace/ui/components/badge";
import { Button } from "@workspace/ui/components/button";
import { CopyPathButton } from "@/components/copy-path-button";
import type {
  CheckoutWorktreeOwnerMetadataResponse,
  RegisteredCheckoutWorktreeEntryResponse,
} from "@/lib/api/generated/models";
import { machinePathFromRoot } from "@/lib/services/machines/locator";
import { chatQueryKeys } from "@/lib/services/chat/queries";
import { CheckoutActions } from "./checkout-actions";
import {
  CheckoutObservationView,
  CheckoutObservationStatus,
} from "./checkout-observation";

type Metadata = CheckoutWorktreeOwnerMetadataResponse;

type Observation = RegisteredCheckoutWorktreeEntryResponse["observation"];

type RowProps = {
  checkout: Metadata;
  observation: Observation | null;
  observedAt: string | null;
  blocked: boolean;
  leading?: ReactNode;
  count?: number;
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
    <details className="group min-w-0">
      <summary className="flex min-h-6 cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground">
        <ChevronRightIcon
          className="size-3 transition-transform group-open:rotate-90 motion-reduce:transition-none"
          aria-hidden="true"
        />
        {ids.length} {ids.length === 1 ? "Chat" : "Chats"}
      </summary>
      <ul className="flex flex-col gap-2 pt-2 text-xs">
        {ids.map((id) => (
          <li key={id} className="flex items-center gap-2">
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

export function CheckoutPathIdentity({
  path: location,
  kind,
  count,
}: {
  path: string;
  kind: Metadata["kind"] | "discovered";
  count?: number;
}) {
  const path = machinePathFromRoot(location) ?? location;
  const name = path.split("/").filter(Boolean).at(-1) ?? path;

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate text-sm font-medium" title={name}>
          {name}
        </span>
        {kind === "main" ? <Badge variant="secondary">Main</Badge> : null}
        {kind === "discovered" ? (
          <Badge variant="outline">Discovered</Badge>
        ) : null}
        {count !== undefined && count > 0 ? (
          <span className="hidden shrink-0 text-xs text-muted-foreground @sm:inline">
            {count} {count === 1 ? "worktree" : "worktrees"}
          </span>
        ) : null}
      </div>
      <code className="truncate text-xs text-muted-foreground" title={location}>
        {path}
      </code>
    </div>
  );
}

function CheckoutRowControls({
  checkout,
  observation,
  observedAt,
  blocked,
  onFailure,
}: RowProps & {
  onFailure: (message: string | null) => void;
}) {
  return (
    <div className="order-3 flex shrink-0 items-center gap-1 pt-1 @md:order-4">
      <CopyPathButton
        location={checkout.path}
        commit={
          observation?.state === "observed" ||
          observation?.state === "directory_missing"
            ? observation.head
            : null
        }
        trigger={<Button variant="ghost" size="icon" />}
      />
      <CheckoutActions
        checkout={checkout}
        observation={observation}
        observedAt={observedAt}
        blocked={blocked || observation?.state === "permission_denied"}
        onFailure={onFailure}
      />
    </div>
  );
}

function CheckoutRowLeading({ leading }: Pick<RowProps, "leading">) {
  return (
    <div className="order-1 mt-1 flex size-8 shrink-0 items-center justify-center">
      {leading ?? (
        <FolderGit2Icon
          className="size-4 text-muted-foreground"
          aria-hidden="true"
        />
      )}
    </div>
  );
}

function CheckoutRowSummary({
  checkout,
  count,
}: Pick<RowProps, "checkout" | "count">) {
  return (
    <div className="order-2 min-w-0 flex-1">
      <CheckoutPathIdentity
        path={checkout.path}
        kind={checkout.kind}
        count={count}
      />
    </div>
  );
}

function CheckoutAssociations({ checkout }: { checkout: Metadata }) {
  return (
    <div className="flex flex-wrap items-start gap-x-3 gap-y-1 pl-11">
      {checkout.kind === "main" ? (
        <span className="inline-flex h-6 items-center gap-1 text-xs text-muted-foreground">
          <MonitorIcon className="size-3" aria-hidden="true" />
          {checkout.executorId}
        </span>
      ) : null}
      <ChatDetails checkout={checkout} />
    </div>
  );
}

export function RegisteredCheckoutRow(props: RowProps) {
  const [failure, setFailure] = useState<string | null>(null);

  return (
    <fieldset
      aria-label={`Checkout ${props.checkout.path}`}
      className="flex min-w-0 flex-col gap-1 py-3"
    >
      <div className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1">
        <CheckoutRowLeading leading={props.leading} />
        <CheckoutRowSummary {...props} />
        <div className="order-4 min-w-0 basis-full pl-11 @md:order-3 @md:w-1/3 @md:basis-auto @md:pl-0 @md:pt-2">
          <CheckoutObservationView observation={props.observation} />
        </div>
        <CheckoutRowControls {...props} onFailure={setFailure} />
      </div>
      <CheckoutAssociations checkout={props.checkout} />
      <div className="pl-11">
        <CheckoutObservationStatus observation={props.observation} />
      </div>
      {failure === null ? null : (
        <div className="pl-11">
          <Alert variant="destructive">
            <AlertTitle>{failure}</AlertTitle>
          </Alert>
        </div>
      )}
    </fieldset>
  );
}
