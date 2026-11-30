"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  ChevronRightIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  CircleStopIcon,
  HistoryIcon,
  LoaderCircleIcon,
} from "lucide-react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@workspace/ui/components/alert-dialog";
import { Button } from "@workspace/ui/components/button";
import { Tip } from "@workspace/ui/components/custom/tip";
import { Kbd } from "@workspace/ui/components/kbd";
import { Skeleton } from "@workspace/ui/components/skeleton";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@workspace/ui/components/sidebar";

import { SidebarRowTitle } from "@/components/sidebar-row-title";
import type { ChatJobResponse } from "@/lib/api/generated/models";
import {
  isLiveChatJob,
  useChatJobs,
  useStopChatJobs,
} from "@/lib/services/jobs/queries";

import { useFinishedJobsPanelState } from "./details-state";
import { FinishedJobsPanel } from "./finished-jobs-panel";
import { JobElapsedTime, jobName } from "./job-display";
import type { SectionView } from "./section-list";

/** The Jobs section, and the panel of finished jobs it can open. */
export interface JobsSectionParts {
  section: SectionView;
  /** Rendered beside the section list; null while the panel is shut. */
  finishedPanel: ReactNode;
}

function jobsSummary(running: number, finished: number): string {
  if (running > 0) return `${String(running)} running`;

  if (finished > 0) return `${String(finished)} finished`;

  return "No jobs";
}

/**
 * Whether the finished-jobs panel is open. It belongs to the Chat it was
 * opened on, so another Chat starts with it shut. It shuts whenever the
 * session details close, by the desktop sidebar or the mobile sheet, and
 * whenever its Finished row leaves the section, so closing it can always
 * return focus to that row. The state lives in the details provider, which
 * widens the sidebar while it is open.
 */
function useFinishedPanel(chatId: string, enabled: boolean) {
  const { openFor, setOpenFor } = useFinishedJobsPanelState();
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!enabled) setOpenFor(null);
  }, [enabled, setOpenFor]);

  const close = () => {
    setOpenFor(null);
    // After the commit: on mobile the trigger's column is inert until then.
    requestAnimationFrame(() => triggerRef.current?.focus());
  };

  return {
    open: enabled && openFor === chatId,
    triggerRef,
    close,
    retire: useCallback(() => setOpenFor(null), [setOpenFor]),
    setOpen: (open: boolean) => (open ? setOpenFor(chatId) : close()),
  };
}

export function useJobsSection(
  chatId: string,
  enabled: boolean,
): JobsSectionParts {
  const jobsQuery = useChatJobs(chatId, enabled);
  const stopJobs = useStopChatJobs();
  const finishedPanel = useFinishedPanel(chatId, enabled);
  const jobs = jobsQuery.data?.items ?? [];
  const finished = jobs.filter((job) => !isLiveChatJob(job));

  return {
    section: {
      title: "Jobs",
      summary: jobsSummary(jobs.length - finished.length, finished.length),
      content: (
        <JobsSectionView
          // A new Chat starts a new section, so an open confirmation never
          // carries one Chat's jobs into another.
          key={chatId}
          jobs={jobs}
          loading={jobsQuery.isPending}
          error={jobsQuery.error?.message}
          onRetry={() => void jobsQuery.refetch()}
          stopFailures={stopJobs.failures}
          stoppingIds={
            stopJobs.isPending ? (stopJobs.variables?.jobIds ?? []) : []
          }
          stopping={stopJobs.isPending}
          onStop={(jobIds) => stopJobs.mutate({ chatId, jobIds })}
          finishedOpen={finishedPanel.open}
          finishedTriggerRef={finishedPanel.triggerRef}
          onFinishedOpenChange={finishedPanel.setOpen}
          onFinishedRetire={finishedPanel.retire}
        />
      ),
    },
    finishedPanel: finishedPanel.open ? (
      <FinishedJobsPanel jobs={finished} onClose={finishedPanel.close} />
    ) : null,
  };
}

interface JobsSectionViewProps {
  jobs: ReadonlyArray<ChatJobResponse>;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  /** The reason each failed stop failed, by job id. */
  stopFailures?: Readonly<Record<string, string>>;
  stoppingIds?: ReadonlyArray<string>;
  stopping?: boolean;
  onStop: (jobIds: Array<string>) => void;
  finishedOpen?: boolean;
  finishedTriggerRef?: Ref<HTMLButtonElement>;
  onFinishedOpenChange: (open: boolean) => void;
  /** Called when the Finished row leaves the section. */
  onFinishedRetire?: () => void;
}

/**
 * The running jobs of the Chat, each with its stop control, and one control
 * that opens the finished jobs in their own panel.
 */
export function JobsSectionView({
  loading = false,
  error,
  onRetry,
  ...view
}: JobsSectionViewProps) {
  if (loading) return <JobsLoading />;

  if (error) return <JobsLoadError error={error} onRetry={onRetry} />;

  return <JobsList {...view} />;
}

/** The loaded section: its stop controls share one confirmation dialog. */
function JobsList({
  jobs,
  stopFailures = {},
  stoppingIds = [],
  stopping = false,
  onStop,
  ...finished
}: Omit<JobsSectionViewProps, "loading" | "error" | "onRetry">) {
  const { request, dialog } = useStopConfirmation(onStop);
  const liveJobs = jobs.filter(isLiveChatJob);
  const finishedCount = jobs.length - liveJobs.length;

  return (
    <div className="flex flex-col gap-1 pb-1">
      <StopAllButton jobs={liveJobs} stopping={stopping} onStop={request} />
      <SidebarMenu>
        <RunningJobs
          jobs={liveJobs}
          emptyLabel={finishedCount === 0 ? "No jobs yet" : "Nothing running"}
          stopping={stopping}
          stoppingIds={stoppingIds}
          stopFailures={stopFailures}
          onStop={request}
        />
        {finishedCount === 0 ? null : (
          <FinishedToggle
            count={finishedCount}
            open={finished.finishedOpen ?? false}
            triggerRef={finished.finishedTriggerRef}
            onOpenChange={finished.onFinishedOpenChange}
            onRetire={finished.onFinishedRetire}
          />
        )}
      </SidebarMenu>
      {dialog}
    </div>
  );
}

/** Asks for a stop, or performs it at once when the click held Shift. */
type StopRequest = (
  jobs: ReadonlyArray<ChatJobResponse>,
  skipConfirmation: boolean,
) => void;

/**
 * Every stop control asks before it stops, since a stopped job cannot be
 * resumed; Shift+click skips the question. The targets outlive the close so
 * the dialog keeps its text while it animates out.
 */
function useStopConfirmation(onStop: (jobIds: Array<string>) => void) {
  const [open, setOpen] = useState(false);
  const [targets, setTargets] = useState<ReadonlyArray<ChatJobResponse>>([]);

  const stop = (jobs: ReadonlyArray<ChatJobResponse>) =>
    onStop(jobs.map(({ id }) => id));

  const request: StopRequest = (jobs, skipConfirmation) => {
    if (skipConfirmation) return stop(jobs);

    setTargets(jobs);
    setOpen(true);
  };

  return {
    request,
    dialog: (
      <StopJobsDialog
        jobs={targets}
        open={open}
        onOpenChange={setOpen}
        onConfirm={() => {
          // AlertDialogAction does not close on its own. A failed stop shows
          // on its job's row, so the dialog has nothing left to wait for.
          setOpen(false);
          stop(targets);
        }}
      />
    ),
  };
}

/**
 * Stops every running job. It heads the list as a destructive button so it
 * does not read as one more row.
 */
function StopAllButton({
  jobs,
  stopping,
  onStop,
}: {
  jobs: ReadonlyArray<ChatJobResponse>;
  stopping: boolean;
  onStop: StopRequest;
}) {
  if (jobs.length < 2) return null;

  // Full width and row height, so it lines up with the job rows below it.
  return (
    <Button
      variant="destructive"
      className="w-full"
      disabled={stopping}
      onClick={(event) => onStop(jobs, event.shiftKey)}
    >
      <CircleStopIcon aria-hidden="true" />
      Stop all {jobs.length} jobs
    </Button>
  );
}

/** The dialog's words: one job goes by its name, several by their count. */
function stopCopy(jobs: ReadonlyArray<ChatJobResponse>) {
  const [only] = jobs;

  if (jobs.length === 1 && only !== undefined) {
    return {
      title: `Stop ${jobName(only)}?`,
      description:
        "The job stops and cannot be resumed. Work it has not finished is lost.",
      action: "Stop",
    };
  }

  return {
    title: `Stop all ${String(jobs.length)} jobs?`,
    description:
      "Every running job in this Chat stops and cannot be resumed. Work they have not finished is lost.",
    action: "Stop all",
  };
}

/** The confirmation a stop owes, with the Shift+click shortcut that skips it. */
function StopJobsDialog({
  jobs,
  open,
  onOpenChange,
  onConfirm,
}: {
  jobs: ReadonlyArray<ChatJobResponse>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const copy = stopCopy(jobs);

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          <AlertDialogDescription>{copy.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <Tip>
          hold <Kbd>Shift</Kbd> as you click a stop to skip this dialog next
          time.
        </Tip>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            {copy.action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function RunningJobs({
  jobs,
  emptyLabel,
  stopping,
  stoppingIds,
  stopFailures,
  onStop,
}: {
  jobs: ReadonlyArray<ChatJobResponse>;
  emptyLabel: string;
  stopping: boolean;
  stoppingIds: ReadonlyArray<string>;
  stopFailures: Readonly<Record<string, string>>;
  onStop: StopRequest;
}) {
  if (jobs.length === 0) {
    // A muted fact row, the shape the Environment section gives an absence.
    return (
      <SidebarMenuItem>
        <span className="flex h-8 min-w-0 items-center gap-2 px-2 text-sm text-muted-foreground [&>svg]:size-4 [&>svg]:shrink-0">
          <CircleDashedIcon aria-hidden="true" />
          <span className="truncate">{emptyLabel}</span>
        </span>
      </SidebarMenuItem>
    );
  }

  return jobs.map((job) => (
    <RunningJobRow
      key={job.id}
      job={job}
      stopping={stopping}
      pending={stoppingIds.includes(job.id)}
      stopFailure={stopFailures[job.id]}
      onStop={onStop}
    />
  ));
}

function FinishedToggle({
  count,
  open,
  triggerRef,
  onOpenChange,
  onRetire,
}: {
  count: number;
  open: boolean;
  triggerRef?: Ref<HTMLButtonElement>;
  onOpenChange: (open: boolean) => void;
  /** Shuts the panel when this row leaves, folded away or with no jobs. */
  onRetire?: () => void;
}) {
  useEffect(() => onRetire, [onRetire]);

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        ref={triggerRef}
        isActive={open}
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        <HistoryIcon />
        <span className="flex-1">Finished</span>
        <span className="text-muted-foreground tabular-nums">{count}</span>
        <ChevronRightIcon />
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function JobsLoading() {
  return (
    <output className="flex flex-col gap-2 px-2 pb-2" aria-label="Loading jobs">
      <Skeleton className="h-7 w-full" />
      <Skeleton className="h-7 w-4/5" />
    </output>
  );
}

/** A quiet row in the empty state's place: the section is a side panel, so
 *  a failed read is a state to retry, not an alert. The transport's own
 *  sentence stays in the tooltip for whoever needs it. */
function JobsLoadError({
  error,
  onRetry,
}: {
  error: string;
  onRetry?: () => void;
}) {
  return (
    <div className="flex h-8 min-w-0 items-center gap-2 px-4 text-sm text-muted-foreground [&>svg]:size-4 [&>svg]:shrink-0">
      <CircleAlertIcon aria-hidden="true" />
      <span className="truncate" title={error}>
        Jobs could not be loaded
      </span>
      {onRetry && (
        <Button variant="ghost" size="xs" className="ml-auto" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

/** The intent fades and scrolls on hover, since all of it is worth reading;
 *  a call without one leaves the job its locator. Either shimmers while the
 *  job runs, as streaming reasoning does. */
function RunningJobTitle({ job }: { job: ChatJobResponse }) {
  return (
    <span className="min-w-0 flex-1">
      {job.intent === null ? (
        <span className="block truncate font-mono text-xs shimmer motion-reduce:animate-none">
          {job.locator}
        </span>
      ) : (
        <SidebarRowTitle text={job.intent} shimmer />
      )}
    </span>
  );
}

/** The time a job has run, or where its stop stands. A failed stop names
 *  itself on its own row, with the transport's sentence as its tooltip. */
function RunningJobStatus({
  job,
  stopRequested,
  stopFailure,
}: {
  job: ChatJobResponse;
  stopRequested: boolean;
  stopFailure?: string;
}) {
  if (stopFailure !== undefined && !stopRequested) {
    return (
      <span
        role="alert"
        title={stopFailure}
        className="shrink-0 text-xs text-destructive"
      >
        Stop failed
      </span>
    );
  }

  return (
    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
      {stopRequested ? (
        "Stopping"
      ) : (
        <JobElapsedTime startedAt={job.startedAt} />
      )}
    </span>
  );
}

/** A running job: a spinner, its name, the time it has run, and its stop. */
function RunningJobRow({
  job,
  stopping,
  pending,
  stopFailure,
  onStop,
}: {
  job: ChatJobResponse;
  stopping: boolean;
  pending: boolean;
  /** Why the last stop of this job failed; the row keeps running. */
  stopFailure?: string;
  onStop: StopRequest;
}) {
  const stopRequested = pending || job.stopRequestedAt !== null;

  return (
    <SidebarMenuItem>
      <div className="flex h-8 items-center gap-2 pr-1 pl-2 text-sm">
        <LoaderCircleIcon
          aria-hidden="true"
          className="size-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
        />
        <RunningJobTitle job={job} />
        <RunningJobStatus
          job={job}
          stopRequested={stopRequested}
          stopFailure={stopFailure}
        />
        <Button
          aria-label={`Stop ${jobName(job)}`}
          variant="ghost"
          size="icon-xs"
          disabled={stopping || stopRequested}
          onClick={(event) => onStop([job], event.shiftKey)}
        >
          <CircleStopIcon aria-hidden="true" />
        </Button>
      </div>
    </SidebarMenuItem>
  );
}
