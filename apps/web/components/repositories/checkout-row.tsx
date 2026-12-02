"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import {
  ChevronDownIcon,
  CircleAlertIcon,
  FolderGit2Icon,
  MessageSquareIcon,
  MonitorIcon,
} from "lucide-react";
import { Button } from "@workspace/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu";
import { CopyPathButton } from "@/components/copy-path-button";
import type {
  CheckoutWorktreeOwnerMetadataResponse,
  RegisteredCheckoutWorktreeEntryResponse,
} from "@/lib/api/generated/models";
import { machinePathFromRoot } from "@/lib/services/machines/locator";
import { chatQueryKeys } from "@/lib/services/chat/queries";
import { CheckoutActions } from "./checkout-actions";
import { CheckoutRef, CheckoutStateWords } from "./checkout-observation";

type Metadata = CheckoutWorktreeOwnerMetadataResponse;

type Observation = RegisteredCheckoutWorktreeEntryResponse["observation"];

type RowProps = {
  checkout: Metadata;
  observation: Observation | null;
  observedAt: string | null;
  blocked: boolean;
  leading?: ReactNode;
  count?: number;
  /** A main checkout's registered worktrees, which an unregister refusal names. */
  worktrees?: ReadonlyArray<string>;
};

/** The leaf of a location: what the owner calls the folder. */
function folderName(location: string) {
  const path = machinePathFromRoot(location) ?? location;

  return { path, name: path.split("/").filter(Boolean).at(-1) ?? path };
}

/** The name's tooltip is the path, so a narrow row that hides the path
 *  line still gives it. */
function RowName({
  name,
  path,
  words,
}: {
  name: string;
  path: string;
  words?: ReactNode;
}) {
  return (
    <div className="flex min-h-5 min-w-0 items-center gap-2">
      <span className="truncate text-sm font-medium" title={path}>
        {name}
      </span>
      {words}
    </div>
  );
}

/** Muted metadata on one line that never wraps: the branch truncates first,
 *  and the path, which the name's tooltip and the copy menu also give, shows
 *  only where the row is wide enough to hold it. */
function RowMeta({
  meta,
  path,
  location,
}: {
  meta?: ReactNode;
  path: string;
  location: string;
}) {
  return (
    <div className="flex min-h-6 min-w-0 items-center gap-3 overflow-hidden text-xs whitespace-nowrap text-muted-foreground">
      {meta}
      {/* `not-sr-only` resets overflow and wrapping, so the inner element
          owns truncation. */}
      <span className="sr-only min-w-0 flex-1 @lg:not-sr-only">
        <code className="block truncate" title={location}>
          {path}
        </code>
      </span>
    </div>
  );
}

function RowFailure({ failure }: { failure: string | null }) {
  if (failure === null) return null;

  return (
    <p
      role="alert"
      className="flex items-start gap-1.5 pt-0.5 text-xs text-destructive"
    >
      <CircleAlertIcon className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
      {failure}
    </p>
  );
}

type RowLayoutProps = {
  label: string;
  location: string;
  leading?: ReactNode;
  words?: ReactNode;
  meta?: ReactNode;
  controls: ReactNode;
  failure: string | null;
};

/**
 * Every tree row has one anatomy: a 32px leading slot (disclosure or icon),
 * the folder name with its state words, one muted metadata line ending in the
 * path, and the row's controls at the end. Nothing aligns into columns, so a
 * main checkout, a worktree and a discovered folder read the same at any
 * width. A failure is one red line under the metadata.
 */
export function CheckoutRowLayout(props: RowLayoutProps) {
  const { path, name } = folderName(props.location);

  return (
    <fieldset
      aria-label={props.label}
      className="flex min-w-0 items-center gap-2 py-1.5"
    >
      <div className="flex size-8 shrink-0 items-center justify-center">
        {props.leading ?? (
          <FolderGit2Icon
            className="size-4 text-muted-foreground"
            aria-hidden="true"
          />
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <RowName name={name} path={path} words={props.words} />
        <RowMeta meta={props.meta} path={path} location={props.location} />
        <RowFailure failure={props.failure} />
      </div>
      <div className="flex shrink-0 items-center">{props.controls}</div>
    </fieldset>
  );
}

function ChatMenuItem({ id, lease }: { id: string; lease: boolean }) {
  const client = useQueryClient();

  const title =
    client.getQueryData<{ title: string | null }>(chatQueryKeys.detail(id))
      ?.title ?? `Chat ${id.slice(0, 8)}`;

  return (
    <DropdownMenuItem render={<Link href={`/chat/${id}`} prefetch={false} />}>
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {lease ? (
        <span
          className="shrink-0 text-xs text-muted-foreground"
          title="This Chat created the worktree"
        >
          Lease
        </span>
      ) : null}
    </DropdownMenuItem>
  );
}

/** The Chats bound to the checkout, behind a button that looks like one. */
function ChatsMenu({ checkout }: { checkout: Metadata }) {
  const ids = [
    ...new Set([
      ...checkout.chatIds,
      ...(checkout.leaseChatId === null ? [] : [checkout.leaseChatId]),
    ]),
  ];

  if (ids.length === 0) return null;

  const noun = ids.length === 1 ? "Chat" : "Chats";
  const label = `${ids.length} ${noun}`;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="outline" size="xs" aria-label={label} />}
      >
        <MessageSquareIcon data-icon="inline-start" aria-hidden="true" />
        {ids.length}
        {/* A narrow row keeps the count and gives the word's width to the
            branch beside it. */}
        <span className="hidden @sm:inline">{noun}</span>
        <ChevronDownIcon data-icon="inline-end" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuGroup>
          {ids.map((id) => (
            <ChatMenuItem
              key={id}
              id={id}
              lease={id === checkout.leaseChatId}
            />
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function CheckoutMeta({
  checkout,
  observation,
  count,
}: Pick<RowProps, "checkout" | "observation" | "count">) {
  return (
    <>
      {checkout.kind === "main" ? (
        <span className="inline-flex shrink-0 items-center gap-1">
          <MonitorIcon className="size-3" aria-hidden="true" />
          <span className="sr-only">Machine</span>
          {checkout.executorId}
        </span>
      ) : null}
      <CheckoutRef observation={observation} />
      {count !== undefined && count > 0 ? (
        <span className="shrink-0">
          {count} {count === 1 ? "worktree" : "worktrees"}
        </span>
      ) : null}
      <ChatsMenu checkout={checkout} />
    </>
  );
}

function RegisteredControls({
  checkout,
  observation,
  observedAt,
  blocked,
  worktrees = [],
  onFailure,
}: RowProps & { onFailure: (message: string | null) => void }) {
  return (
    <>
      <CopyPathButton
        location={checkout.path}
        commit={
          observation?.state === "observed" ||
          observation?.state === "directory_missing"
            ? observation.head
            : null
        }
        trigger={<Button variant="ghost" size="icon-sm" />}
      />
      <CheckoutActions
        checkout={checkout}
        observation={observation}
        observedAt={observedAt}
        blocked={blocked || observation?.state === "permission_denied"}
        worktrees={worktrees}
        onFailure={onFailure}
      />
    </>
  );
}

export function RegisteredCheckoutRow(props: RowProps) {
  const [failure, setFailure] = useState<string | null>(null);
  const { checkout, observation } = props;

  return (
    <CheckoutRowLayout
      label={`Checkout ${checkout.path}`}
      location={checkout.path}
      leading={props.leading}
      words={<CheckoutStateWords observation={observation} />}
      meta={
        <CheckoutMeta
          checkout={checkout}
          observation={observation}
          count={props.count}
        />
      }
      failure={failure}
      controls={<RegisteredControls {...props} onFailure={setFailure} />}
    />
  );
}
