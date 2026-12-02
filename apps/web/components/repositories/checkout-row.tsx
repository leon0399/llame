"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import {
  ArrowUpRightIcon,
  CopyIcon,
  FolderGit2Icon,
  MessageSquareIcon,
  MonitorIcon,
  type LucideIcon,
} from "lucide-react";
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@workspace/ui/components/dropdown-menu";
import { toast } from "@workspace/ui/components/sonner";
import type {
  CheckoutWorktreeOwnerMetadataResponse,
  RegisteredCheckoutWorktreeEntryResponse,
} from "@/lib/api/generated/models";
import { copyText } from "@/lib/clipboard";
import { machinePathFromRoot } from "@/lib/services/machines/locator";
import { ArchivedBadge } from "@/components/archived-badge";
import { ChatTitle, useChatTitle } from "@/components/chat-title";
import { CheckoutActions } from "./checkout-actions";
import { CheckoutRef, CheckoutStateWords } from "./checkout-observation";

type Metadata = CheckoutWorktreeOwnerMetadataResponse;

type Observation = RegisteredCheckoutWorktreeEntryResponse["observation"];

/** The path a terminal on the Machine takes, and its last segment. */
export function folderOf(location: string) {
  const path = machinePathFromRoot(location) ?? location;

  return { path, name: path.split("/").filter(Boolean).at(-1) ?? path };
}

type RowLayoutProps = {
  label: string;
  icon: LucideIcon;
  title: string;
  /** Full text behind a truncated title: the path a terminal takes. */
  hint: string;
  /** Text that shows only on a wide row, such as a main checkout's path. */
  wide?: ReactNode;
  meta?: ReactNode;
  words?: ReactNode;
  controls: ReactNode;
};

/**
 * Every tree row is one line: an icon, a title, what is checked out, then
 * state words and the row's single control at the end. A main checkout adds
 * its path where the row is wide enough. Nothing is ever inserted under a
 * row, so a refresh or a failed action never moves the rows below it.
 */
export function CheckoutRowLayout(props: RowLayoutProps) {
  const Glyph = props.icon;

  return (
    <fieldset aria-label={props.label} className="flex min-w-0 flex-col">
      <div className="flex h-9 min-w-0 items-center gap-2">
        <Glyph
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span
            className="max-w-1/2 shrink-0 truncate text-sm font-medium"
            title={props.hint}
          >
            {props.title}
          </span>
          {props.wide}
          <span className="flex min-w-0 items-center gap-3 text-xs text-muted-foreground">
            {props.meta}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {props.words}
          {props.controls}
        </div>
      </div>
    </fieldset>
  );
}

/** A main checkout's path: in the row from `@lg`, otherwise read only by
 *  assistive technology. `not-sr-only` resets overflow and wrapping, so the
 *  inner element owns truncation. */
function WidePath({ location, path }: { location: string; path: string }) {
  return (
    <span className="sr-only min-w-0 @lg:not-sr-only">
      <code
        className="block truncate text-xs text-muted-foreground"
        title={location}
      >
        {path}
      </code>
    </span>
  );
}

function boundChats(checkout: Metadata) {
  return [
    ...new Set([
      ...checkout.chatIds,
      ...(checkout.leaseChatId === null ? [] : [checkout.leaseChatId]),
    ]),
  ];
}

/** How many Chats are bound, as a quiet count; the row menu opens them. */
function ChatCount({ count }: { count: number }) {
  if (count === 0) return null;

  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
      <MessageSquareIcon className="size-3" aria-hidden="true" />
      {count}
      <span className="sr-only">
        {count === 1 ? " bound Chat" : " bound Chats"}
      </span>
    </span>
  );
}

/** The app's Archived badge, once the Chat card says so. */
function ArchivedMarker({ id }: { id: string }) {
  return useChatTitle(id).archived ? <ArchivedBadge /> : null;
}

/** How many Chats the menu lists; the rest are a count. Opening the menu
 *  loads one card per listed Chat, so this also bounds its requests.
 *  ponytail: newest by creation, not by activity, and archived Chats count;
 *  #2063 moves counts and recently active Chats into the checkout response. */
const LISTED_CHATS = 5;

/** The newest bound Chats, always with a worktree's lease Chat, which says
 *  where the worktree came from, and how many are left out. */
function listedChats(checkout: Metadata) {
  const all = boundChats(checkout);
  const newest = [...checkout.chatIds].reverse().slice(0, LISTED_CHATS);
  const lease = checkout.leaseChatId;

  const listed =
    lease === null || newest.includes(lease)
      ? newest
      : [...newest.slice(0, LISTED_CHATS - 1), lease];

  return { listed, more: all.length - listed.length };
}

function ChatMenuItem({ id, lease }: { id: string; lease: boolean }) {
  // A new tab keeps the catalog or the Project sheet the owner is working
  // in; the trailing arrow says so before the click.
  return (
    <DropdownMenuItem
      inset
      render={
        <Link
          href={`/chat/${id}`}
          prefetch={false}
          target="_blank"
          rel="noopener noreferrer"
        />
      }
    >
      <ChatTitle id={id} />
      <ArchivedMarker id={id} />
      {lease ? (
        <span
          className="shrink-0 text-xs text-muted-foreground"
          title="This Chat created the worktree"
        >
          Lease
        </span>
      ) : null}
      <ArrowUpRightIcon className="text-muted-foreground" aria-hidden="true" />
      <span className="sr-only">(opens in a new tab)</span>
    </DropdownMenuItem>
  );
}

async function copy(text: string, what: string) {
  if (await copyText(text)) toast.success(`Copied the ${what}.`);
  else toast.error(`Couldn't copy the ${what}.`);
}

/** The bound Chats as links, capped, with how many more there are. */
function ChatsGroup({ checkout }: { checkout: Metadata }) {
  const { listed, more } = listedChats(checkout);

  if (listed.length === 0) return null;

  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel inset>Chats</DropdownMenuLabel>
        {listed.map((id) => (
          <ChatMenuItem key={id} id={id} lease={id === checkout.leaseChatId} />
        ))}
        {more === 0 ? null : (
          <DropdownMenuLabel inset>
            and {more} more {more === 1 ? "Chat" : "Chats"}
          </DropdownMenuLabel>
        )}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
    </>
  );
}

/** One iconed entry; what to copy is a choice inside it. */
function CopySubmenu({
  checkout,
  commit,
}: {
  checkout: Metadata;
  commit: string | null;
}) {
  const { path } = folderOf(checkout.path);

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <CopyIcon aria-hidden="true" />
        Copy
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <DropdownMenuItem onClick={() => void copy(path, "path")}>
          Path
        </DropdownMenuItem>
        {path === checkout.path ? null : (
          <DropdownMenuItem onClick={() => void copy(checkout.path, "locator")}>
            Locator
          </DropdownMenuItem>
        )}
        {commit === null ? null : (
          <DropdownMenuItem onClick={() => void copy(commit, "commit hash")}>
            Commit hash
          </DropdownMenuItem>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** The row menu's first groups: the bound Chats as links, then copying. */
function RowMenuItems(props: { checkout: Metadata; commit: string | null }) {
  return (
    <>
      <ChatsGroup checkout={props.checkout} />
      <CopySubmenu {...props} />
    </>
  );
}

type RowProps = {
  checkout: Metadata;
  observation: Observation | null;
  blocked: boolean;
  /** A main checkout's registered worktrees, which an unregister refusal names. */
  worktrees?: ReadonlyArray<string>;
  /** The inventory read's state, after the main checkout's branch. */
  status?: ReactNode;
};

export function RegisteredCheckoutRow(props: RowProps) {
  const { checkout, observation } = props;
  const { path, name } = folderOf(checkout.path);
  const main = checkout.kind === "main";

  const commit =
    observation?.state === "observed" ||
    observation?.state === "directory_missing"
      ? observation.head
      : null;

  return (
    <CheckoutRowLayout
      label={`Checkout ${checkout.path}`}
      icon={main ? MonitorIcon : FolderGit2Icon}
      title={main ? checkout.executorId : name}
      hint={path}
      wide={main ? <WidePath location={checkout.path} path={path} /> : null}
      meta={
        <>
          <CheckoutRef observation={observation} />
          {props.status}
        </>
      }
      words={
        <>
          <CheckoutStateWords observation={observation} />
          <ChatCount count={boundChats(checkout).length} />
        </>
      }
      controls={
        <CheckoutActions
          checkout={checkout}
          observation={observation}
          blocked={props.blocked || observation?.state === "permission_denied"}
          worktrees={props.worktrees ?? []}
          menuItems={<RowMenuItems checkout={checkout} commit={commit} />}
        />
      }
    />
  );
}
