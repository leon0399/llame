"use client";

import type { ReactNode } from "react";
import {
  BookMarkedIcon,
  ArrowUpRightIcon,
  FolderIcon,
  GitBranchIcon,
  GitCommitIcon,
  GitCompareArrowsIcon,
  GitMergeIcon,
  FolderKanbanIcon,
  MonitorIcon,
  ServerIcon,
  TriangleAlertIcon,
} from "lucide-react";
import Link from "next/link";

import { Button } from "@workspace/ui/components/button";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
} from "@workspace/ui/components/sidebar";
import { Skeleton } from "@workspace/ui/components/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip";
import { cn } from "@workspace/ui/lib/utils";

import { RelativeTime } from "@/components/relative-time";
import { CopyPathButton } from "@/components/copy-path-button";
import { ForgeMark } from "@/components/forge-mark";
import { MACHINE_FAILURE_LABELS } from "@/lib/services/machines/labels";
import { machinePathFromRoot } from "@/lib/services/machines/locator";
import type { MachineResponse } from "@/lib/services/machines/queries";
import type {
  GitStateOkResponse,
  GitStateUnavailableResponse,
  GitStateUnboundResponse,
} from "@/lib/services/git-state/queries";
import { forgePage } from "@/lib/services/repositories/forge";

export interface EnvironmentProject {
  id: string;
  name: string;
}

/** The registered checkout a Workspace root is. */
export interface EnvironmentCheckout {
  /** The repository, under the name the Chat's Project gives it. */
  repository: string;
  /** Its canonical remote, null when it has none. */
  remote: string | null;
  kind: "main" | "worktree";
}

/** What the git-state route said, or that it is still being read or failed. */
export type EnvironmentGitState =
  | { status: "loading" }
  | { status: "error" }
  | GitStateOkResponse
  | GitStateUnboundResponse
  | GitStateUnavailableResponse;

export interface EnvironmentSectionProps {
  /** False until the Chat's card is in the cache; every row is a skeleton
   *  until then. */
  chatLoaded: boolean;
  /** Canonical root of the Chat's Workspace binding; null when unbound. */
  workspaceRoot: string | null;
  /** Optional owner action beside Copy, including unpinning an unavailable root. */
  workspaceAction?: ReactNode;
  /** The checkout that root is; null when it is none, undefined while the
   *  checkout and repository reads settle. */
  checkout: EnvironmentCheckout | null | undefined;
  /** The live state of the repository the root is in. */
  gitState: EnvironmentGitState;
  /** Machine the root names; undefined for a local root. */
  machineName: string | undefined;
  /** Status of that Machine; undefined while loading or when unconfigured. */
  machine: MachineResponse | undefined;
  /** True while the Machines list is still loading. */
  machineLoading: boolean;
  /** The Chat's Project; null when it has none, undefined while loading. */
  project: EnvironmentProject | null | undefined;
}

/** A row that states a fact without acting on it. */
function StaticRow({
  icon,
  muted = false,
  children,
}: {
  icon: React.ReactNode;
  muted?: boolean;
  children: React.ReactNode;
}) {
  return (
    <SidebarMenuItem>
      <span
        className={cn(
          "flex h-8 min-w-0 items-center gap-2 px-2 text-sm [&>svg]:size-4 [&>svg]:shrink-0",
          muted && "text-muted-foreground",
        )}
      >
        {icon}
        <span className="truncate">{children}</span>
      </span>
    </SidebarMenuItem>
  );
}

/** When the hub last reached the Machine, kept current while shown. */
function LastSeen({ machine }: { machine: MachineResponse | undefined }) {
  if (machine === undefined) return <>Status unknown</>;

  if (machine.lastSeenAt === null) return <>Never connected</>;

  return (
    <>
      Last seen <RelativeTime date={machine.lastSeenAt} />
    </>
  );
}

function machineState(machine: MachineResponse | undefined) {
  if (machine === undefined) return "Unknown";

  return machine.status === "online" ? "Online" : "Offline";
}

function MachineStatusBadge({
  state,
  failure,
  loading,
}: {
  state: ReturnType<typeof machineState>;
  failure: string | undefined;
  loading: boolean;
}) {
  if (loading) {
    return <Skeleton className="ml-auto h-3 w-12 shrink-0" />;
  }

  return (
    <span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs font-medium whitespace-nowrap">
      {failure ? (
        <TriangleAlertIcon aria-hidden="true" className="text-destructive" />
      ) : (
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            state === "Online"
              ? "bg-success"
              : state === "Offline"
                ? "bg-destructive"
                : "bg-muted-foreground",
          )}
        />
      )}
      {state}
    </span>
  );
}

function MachineContactTooltip({
  machine,
  failure,
}: {
  machine: MachineResponse | undefined;
  failure: string | undefined;
}) {
  return (
    <TooltipContent side="left">
      {failure === undefined ? (
        <LastSeen machine={machine} />
      ) : (
        <div className="grid gap-1">
          <span>{machine?.name}</span>
          <span>Offline · {failure}</span>
          <span>
            <LastSeen machine={machine} />
          </span>
        </div>
      )}
    </TooltipContent>
  );
}

/** The Machine the Workspace is on, its state, and why it is offline. */
function MachineRow({
  machineName,
  machine,
  loading,
}: {
  machineName: string;
  machine: MachineResponse | undefined;
  loading: boolean;
}) {
  const failure =
    machine?.status === "offline" && machine.failureReason !== null
      ? MACHINE_FAILURE_LABELS[machine.failureReason]
      : undefined;

  const state = machineState(machine);
  const label = [machineName, state, failure].filter(Boolean).join(", ");

  return (
    <SidebarMenuItem>
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuButton
              aria-label={label}
              render={<Link href="/settings" prefetch={false} />}
            />
          }
        >
          <ServerIcon aria-hidden="true" />
          <span className="min-w-0 truncate">{machineName}</span>
          <MachineStatusBadge
            state={state}
            failure={failure}
            loading={loading}
          />
        </TooltipTrigger>
        <MachineContactTooltip machine={machine} failure={failure} />
      </Tooltip>
    </SidebarMenuItem>
  );
}

/**
 * The Workspace root as the path a terminal takes there. The row only states
 * it. Copy offers the Machine path or locator, followed by the owner's pin
 * action. An unavailable root retains its recovery action without Copy.
 */
function WorkspaceRow({
  workspaceRoot,
  workspaceAction,
}: Pick<EnvironmentSectionProps, "workspaceRoot" | "workspaceAction">) {
  const path =
    workspaceRoot === null
      ? null
      : (machinePathFromRoot(workspaceRoot) ?? workspaceRoot);

  return (
    <SidebarMenuItem>
      <div className="flex items-center gap-1 pr-1">
        <span className="flex h-8 min-w-0 flex-1 items-center gap-2 px-2 text-sm [&>svg]:size-4 [&>svg]:shrink-0">
          <FolderIcon />
          {path === null ? (
            <span className="truncate text-muted-foreground">No Workspace</span>
          ) : (
            <span className="truncate font-mono text-xs" title={path}>
              {path}
            </span>
          )}
        </span>
        {workspaceRoot === null ? null : (
          <CopyPathButton
            location={workspaceRoot}
            trigger={<Button variant="ghost" size="icon-sm" />}
          />
        )}
        {workspaceAction}
      </div>
    </SidebarMenuItem>
  );
}

/**
 * The repository the Workspace is a checkout of. On a known forge the row is
 * the link to its page, named the way the forge names it (`owner/name`) under
 * the forge's mark, with an outward arrow that says the link leaves Stead.
 * Elsewhere it states the remote, or the repository's name when it has none.
 */
function RepositoryRow({ checkout }: { checkout: EnvironmentCheckout }) {
  const page = forgePage(checkout.remote);

  if (page === undefined) {
    return (
      <StaticRow icon={<BookMarkedIcon />}>
        <span className="font-mono text-xs">
          {checkout.remote ?? checkout.repository}
        </span>
      </StaticRow>
    );
  }

  return (
    <SidebarMenuItem>
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuButton
              render={
                <a
                  href={page.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${page.slug} on ${page.name}, opens in a new tab`}
                />
              }
            />
          }
        >
          <ForgeMark forge={page.name} />
          <span className="min-w-0 flex-1 truncate">{page.slug}</span>
          <ArrowUpRightIcon className="text-muted-foreground" />
        </TooltipTrigger>
        <TooltipContent side="left">Open on {page.name}</TooltipContent>
      </Tooltip>
    </SidebarMenuItem>
  );
}

function branchLabel(state: GitStateOkResponse) {
  if (!state.detached) return state.branch ?? "No branch";

  return `Detached HEAD at ${state.head?.short ?? "unknown"}`;
}

/** The branch the Workspace repository has checked out right now, marked when
 *  the Workspace is a worktree rather than the clone itself. */
function BranchRow({
  label,
  muted = false,
  worktree,
}: {
  label: string;
  muted?: boolean;
  worktree: boolean;
}) {
  return (
    <SidebarMenuItem>
      <span
        className={cn(
          "flex h-8 min-w-0 items-center gap-2 pr-2 pl-2 text-sm [&>svg]:size-4 [&>svg]:shrink-0",
          muted && "text-muted-foreground",
        )}
      >
        <GitBranchIcon />
        <span className="min-w-0 flex-1 truncate font-mono text-xs">
          {label}
        </span>
        {worktree ? (
          <span className="shrink-0 text-xs text-muted-foreground">
            Worktree
          </span>
        ) : null}
      </span>
    </SidebarMenuItem>
  );
}

function upstreamLabel({ upstream }: GitStateOkResponse) {
  if (upstream === null) return "No upstream";

  if (upstream.gone) return `${upstream.name} · upstream gone`;
  const counts = `${upstream.ahead ?? 0} ahead, ${upstream.behind ?? 0} behind`;

  const updated =
    upstream.updatedAt === null
      ? "update time unknown"
      : `as of ${upstream.updatedAt.slice(0, 16).replace("T", " ")} UTC`;

  return `${upstream.name} · ${counts} · ${updated}`;
}

function countsLabel({ counts }: GitStateOkResponse) {
  const entries: Array<[number, string]> = [
    [counts.staged, "staged"],
    [counts.unstaged, "unstaged"],
    [counts.untracked, "untracked"],
    [counts.conflicted, "conflicted"],
  ];

  const parts = entries.flatMap(([count, name]) =>
    count > 0 ? [`${count} ${name}`] : [],
  );

  return parts.length === 0 ? "No changes" : parts.join(" · ");
}

function operationLabel({ operation }: GitStateOkResponse) {
  if (operation === null) return null;

  const step =
    operation.step !== undefined && operation.total !== undefined
      ? `, step ${operation.step} of ${operation.total}`
      : "";

  return `${operation.kind} in progress${step}`;
}

/** The live repository block: branch, upstream, change counts, and any
 *  operation in progress. */
function GitStateOkRows({
  state,
  worktree,
}: {
  state: GitStateOkResponse;
  worktree: boolean;
}) {
  const operation = operationLabel(state);

  return (
    <>
      <BranchRow label={branchLabel(state)} worktree={worktree} />
      <StaticRow icon={<GitCompareArrowsIcon />} muted>
        <span className="text-xs">{upstreamLabel(state)}</span>
      </StaticRow>
      <StaticRow icon={<GitCommitIcon />} muted>
        <span className="text-xs">{countsLabel(state)}</span>
      </StaticRow>
      {operation === null ? null : (
        <StaticRow icon={<GitMergeIcon />}>
          <span className="text-xs">{operation}</span>
        </StaticRow>
      )}
    </>
  );
}

/** The Repository block of a bound Chat, fed by the git-state route. */
function GitStateRows({
  gitState,
  worktree,
}: {
  gitState: EnvironmentGitState;
  worktree: boolean;
}) {
  switch (gitState.status) {
    case "loading":
      return <SkeletonRow />;
    case "error":
      return (
        <BranchRow
          label="Git state could not be read"
          muted
          worktree={worktree}
        />
      );
    case "unbound":
      return null;
    case "unavailable":
      return <BranchRow label={gitState.line} muted worktree={worktree} />;
    case "ok":
      return <GitStateOkRows state={gitState} worktree={worktree} />;
  }
}

function ProjectRow({ project }: { project: EnvironmentProject }) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        render={<Link href={`/projects/${project.id}`} prefetch={false} />}
      >
        <FolderKanbanIcon />
        <span>{project.name}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** Where a bound Chat runs, the repository it is in when the root is a
 *  registered checkout, and the live git state. */
function BoundRows({
  checkout,
  gitState,
  machineName,
  machine,
  machineLoading,
}: Pick<
  EnvironmentSectionProps,
  "checkout" | "gitState" | "machineName" | "machine" | "machineLoading"
>) {
  return (
    <>
      {machineName === undefined ? (
        <StaticRow icon={<MonitorIcon />}>This host</StaticRow>
      ) : (
        <MachineRow
          machineName={machineName}
          machine={machine}
          loading={machineLoading}
        />
      )}
      {checkout == null ? null : <RepositoryRow checkout={checkout} />}
      <GitStateRows
        gitState={gitState}
        worktree={checkout?.kind === "worktree"}
      />
    </>
  );
}

/** A loading row: the shadcn menu skeleton in its list item. */
function SkeletonRow() {
  return (
    <SidebarMenuItem>
      <SidebarMenuSkeleton showIcon />
    </SidebarMenuItem>
  );
}

function ProjectSlot({
  project,
}: {
  project: EnvironmentProject | null | undefined;
}) {
  if (project === undefined) return <SkeletonRow />;

  return project === null ? null : <ProjectRow project={project} />;
}

/**
 * The Chat's environment as compact sidebar rows: its Project, where its
 * tools run, and the Workspace path. Rows only appear for what the Chat has;
 * what is still loading shows as skeleton rows of the same height.
 */
export function EnvironmentSection(props: EnvironmentSectionProps) {
  if (!props.chatLoaded) {
    return (
      <SidebarMenu>
        <SkeletonRow />
        <SkeletonRow />
      </SidebarMenu>
    );
  }

  const { workspaceRoot } = props;

  return (
    <SidebarMenu>
      <ProjectSlot project={props.project} />
      {workspaceRoot === null ? null : <BoundRows {...props} />}
      <WorkspaceRow
        workspaceRoot={workspaceRoot}
        workspaceAction={props.workspaceAction}
      />
    </SidebarMenu>
  );
}

/** The folded section's one line: where the Chat is, most specific first; a
 *  skeleton until the Chat is known. */
export function environmentSummary({
  chatLoaded,
  workspaceRoot,
  machineName,
  project,
}: EnvironmentSectionProps): ReactNode {
  if (!chatLoaded) return <Skeleton className="h-3 w-16" />;

  if (workspaceRoot === null) return project?.name ?? "No Workspace";
  const path = machinePathFromRoot(workspaceRoot) ?? workspaceRoot;
  const folder = path.replace(/\/+$/, "").split("/").pop() || path;

  return machineName === undefined ? folder : `${machineName} · ${folder}`;
}
