import {
  type GitFailure,
  type GitInspectSuccess,
} from '@workspace/machine-protocol';

import { type ExecutorTarget } from '../machines/executor-git.service';
import { gitFailureMessage } from '../machines/git-failure';
import { NativeFilesRepository } from '../runs/native-files-repository';
import { RunEventsRepository } from '../runs/runs-repository';
import { type ToolContext, type ToolResult, type WorktreeGit } from './types';
import {
  settlePathUses,
  type PathUseHandles,
  type PathUseHandle,
} from './workspace-worktree-path-uses';
import {
  admitNativeAttemptWorktreeUses,
  admitNativeRunRootUse,
} from './workspace-worktree-entry-admission';
import {
  commitProtectedWorktree,
  dispatchWorktreeAdd,
} from './workspace-worktree-entry-add';
import { planWorktree } from './workspace-worktree-entry-planning';
import { commitWorktree, Rollback } from './workspace-worktree-entry-commit';
import { executorFailure, type Failed } from './workspace-worktree-failure';
import { entryMachine, type EntryMachine } from './workspace-worktree-target';
import { type WorkspaceAuthority } from './workspace-binding';
import { type WorktreeName } from './workspace-worktree';

/*
 * The effectful half of a worktree entry (openspec `repositories`, design D5).
 *
 * The caller has already decided the submitted path and the canonical source
 * clone under the `enter_workspace` group; this module decides the inspected
 * main clone and the canonical worktree directory, appends the durable
 * `worktree` attempt, calls `git.worktreeAdd`, and commits the checkout, the
 * lease, the adopted rows, the attempt's result, and the bound root in ONE
 * transaction under the binding fence.
 *
 * Order is the contract. No write happens before the directory decision, and no
 * row survives a failure: the commit transaction rolls back through a
 * {@link Rollback} sentinel, so a refused, failed, or superseded call leaves the
 * Chat bound to its previous root with its generation unchanged.
 */

/** The validated model input of a `worktree` call. */
export type WorktreeEntryInput = {
  /** The authority the caller's entry already established. */
  readonly authority: WorkspaceAuthority;
  /** The canonical address of the submitted source clone. */
  readonly canonical: string;
  /** A supplied name, already validated, or `undefined` to generate one. */
  readonly name: WorktreeName | undefined;
  readonly baseRef: string | undefined;
};

/** The worktree one successful entry created, as its result names it. */
export type WorktreeBinding = {
  readonly path: string;
  readonly branch: string;
  readonly baseCommit: string;
};

/** What one worktree entry did: a binding, or the observation that ended it. */
export type WorktreeOutcome =
  | { readonly status: 'failed'; readonly result: ToolResult }
  | {
      readonly status: 'bound' | 'switched' | 'unchanged';
      readonly root: string;
      readonly generation: number;
      readonly worktree: WorktreeBinding;
    };

/**
 * The settled failure a commit transaction rolls back to. Throwing it inside
 * `runAs` discards every row the transaction wrote, and the caller outside
 * answers the outcome it carries.
 */
export function worktreeFailed(message: string): Failed {
  return {
    status: 'failed',
    result: { status: 'error', type: 'worktree_failed', message },
  };
}

/** One git failure as the observation a worktree call reports. */
export function gitFailureOutcome(failure: GitFailure): Failed {
  return worktreeFailed(gitFailureMessage(failure));
}

export type Creation = {
  readonly context: ToolContext;
  readonly worktree: WorktreeEntryInput;
  readonly executors: WorktreeGit;
  readonly machine: EntryMachine;
  readonly target: ExecutorTarget;
  readonly runId: string;
  readonly toolCallId: string;
};

/** The decided source, name, and directory of one entry, before any write. */
export type Plan = {
  /** The canonical locator of the main clone, where every decision applies. */
  readonly mainClone: string;
  /** The absolute path of the main clone, where placement does math. */
  readonly mainPath: string;
  /** The selected Checkout root, whose included files the add copies. */
  readonly copySource: string;
  /** The canonical locator of the new worktree directory. */
  readonly directory: string;
  readonly branch: string;
  readonly baseRef: string | undefined;
};

type NativePathUseHandles = PathUseHandles;

export async function enterWorktree(
  context: ToolContext,
  input: WorktreeEntryInput,
): Promise<WorktreeOutcome> {
  const executors = context.executorGit;
  const runId = context.runId;
  const toolCallId = context.toolCallId;

  if (
    executors === undefined ||
    runId === undefined ||
    toolCallId === undefined
  )
    return worktreeFailed('This process cannot create a worktree.');

  try {
    const machine = entryMachine(input);

    return await createWorktree({
      context,
      worktree: input,
      executors,
      machine,
      target: machine.target,
      runId,
      toolCallId,
    });
  } catch (error) {
    // Every read is inside this catch and every mutation is caught where it
    // is sent, so no failure here can carry a leftover-directory claim.
    return executorFailure(error, input.authority.executorId);
  }
}

/** The ordered body: inspect and decide, record the attempt, add, commit. */
async function createWorktree(creation: Creation): Promise<WorktreeOutcome> {
  const inspection = await creation.executors.inspect(
    creation.target,
    creation.worktree.canonical,
  );

  if (inspection.status === 'error') return gitFailureOutcome(inspection);

  const plan = await planWorktree(creation, inspection);

  if ('status' in plan) return plan;

  const added = await addedWorktree(creation, plan);

  if ('status' in added) return added;

  return commitAddedWorktree(creation, plan, inspection, added);
}

async function commitAddedWorktree(
  creation: Creation,
  plan: Plan,
  inspection: GitInspectSuccess,
  added: { readonly head: string; readonly pathUses: NativePathUseHandles },
): Promise<WorktreeOutcome> {
  const rootUse = await admitAddedRoot(creation, plan, added.pathUses);

  if ('status' in rootUse) return rootUse;

  const paths = creation.context.executionPaths;

  if (paths === undefined)
    return {
      status: 'failed',
      result: {
        status: 'error',
        type: 'executor_unavailable',
        message: 'Execution-path admission is unavailable.',
      },
    };

  const commit = {
    ...creation,
    inspection,
    plan,
    pathUses: added.pathUses,
    leaseBaseRef: plan.baseRef ?? added.head,
    baseCommit: added.head,
  };

  return commitProtectedWorktree({
    capability: paths,
    pathUses: added.pathUses,
    rootUse,
    commit: () =>
      creation.context.tenantDb.runAs(creation.context.userId, (db) =>
        commitWorktree(db, commit),
      ),
    rollback: (error) =>
      error instanceof Rollback ? error.outcome : undefined,
  });
}

async function admitAddedRoot(
  creation: Creation,
  plan: Plan,
  pathUses: NativePathUseHandles,
): Promise<PathUseHandle | Failed> {
  const rootUse = await admitNativeRunRootUse(creation.context.executionPaths, {
    ownerUserId: creation.context.userId,
    chatId: creation.context.chatId,
    runId: creation.runId,
    machineName: creation.target.machine,
    canonicalPath: creation.executors.executorPath(
      creation.target,
      plan.directory,
    ),
  });

  if ('status' in rootUse) {
    const paths = creation.context.executionPaths;

    if (paths !== undefined) await settlePathUses(paths, pathUses, true);

    return {
      status: 'failed',
      result: { ...rootUse.result, leftDirectory: plan.directory },
    };
  }

  return rootUse;
}

/**
 * The durable attempt and the add. The attempt is committed before the effect,
 * so a redelivered Run replays this call instead of creating a second worktree.
 */
async function addedWorktree(
  creation: Creation,
  plan: Plan,
): Promise<
  { readonly head: string; readonly pathUses: NativePathUseHandles } | Failed
> {
  const paths = creation.context.executionPaths;

  if (paths === undefined)
    return {
      status: 'failed',
      result: {
        status: 'error',
        type: 'executor_unavailable',
        message: 'Execution-path admission is unavailable.',
      },
    };

  return dispatchWorktreeAdd({
    plan: {
      source: plan.mainClone,
      branch: plan.branch,
      baseRef: plan.baseRef,
      copySource: plan.copySource,
      directory: plan.directory,
    },
    recordAttempt: () => recordAttempt(creation, plan),
    admitPathUses: () => admitAttemptPaths(creation, plan, paths),
    worktreeAdd: (request) =>
      creation.executors.worktreeAdd(creation.target, request),
    settlePathUses: (handles, unknown) =>
      settlePathUses(paths, handles, unknown),
    transportFailure: (error) =>
      executorFailure(error, creation.target.machine, plan.directory),
    refuseElsewhere: () => refuseElsewhere(creation, plan),
    settledFailure: (failure) => settledFailure(creation, failure),
  });
}

function admitAttemptPaths(
  creation: Creation,
  plan: Plan,
  paths: NonNullable<ToolContext['executionPaths']>,
) {
  return admitNativeAttemptWorktreeUses(
    paths,
    {
      ownerUserId: creation.context.userId,
      chatId: creation.context.chatId,
      runId: creation.runId,
      toolCallId: creation.toolCallId,
      machineName: creation.target.machine,
      canonicalPath: (address) =>
        creation.executors.executorPath(creation.target, address),
    },
    {
      source: plan.mainClone,
      copySource: plan.copySource,
      destination: plan.directory,
    },
  );
}

/**
 * The durable `native.result` of a known failure, written in its own
 * transaction once the attempt is recorded. Without it a redelivered Run reads
 * the bare attempt as an unknown outcome; the failed call wrote no catalog,
 * lease, or binding row, so the result is the whole settlement. A genuinely
 * unknown outcome keeps its result absent: the directory may exist, and only an
 * inspection can decide.
 */
async function settledFailure(
  creation: Creation,
  failed: Failed,
): Promise<Failed> {
  if (failed.result.type !== 'outcome_unknown') {
    await creation.context.tenantDb.runAs(creation.context.userId, (db) =>
      new RunEventsRepository(db).append(creation.runId, 'native.result', {
        toolCallId: creation.toolCallId,
        result: {
          status: 'error',
          type: failed.result.type,
          message: failed.result.message,
          ...(failed.result.leftDirectory !== undefined && {
            leftDirectory: failed.result.leftDirectory,
          }),
        },
      }),
    );
  }

  return failed;
}

/** The durable `native.attempt`, or the observation that supersedes the call. */
async function recordAttempt(
  creation: Creation,
  plan: Plan,
): Promise<Failed | undefined> {
  const { context } = creation;

  const guarded = await context.tenantDb.runAs(context.userId, (db) =>
    new NativeFilesRepository(db).begin({
      runId: creation.runId,
      userId: context.userId,
      fence: { bound: false },
      deliverySequence: context.nativeDeliverySequence,
      attemptId: context.attemptId,
      toolCallId: creation.toolCallId,
      operation: 'worktree',
      path: plan.directory,
    }),
  );

  if (guarded?.status === 'error') return { status: 'failed', result: guarded };

  // A durable result settles the call before this tool runs, so a success here
  // means a replay raced that settlement: report it without a second add.
  if (guarded !== undefined)
    return worktreeFailed(
      'This worktree call already recorded a result; inspect the Workspace before retrying.',
    );

  return undefined;
}

/**
 * A directory that lands elsewhere is retained for explicit owner recovery.
 * Its actual location has no removal authority or durable removal reservation.
 */
async function refuseElsewhere(
  creation: Creation,
  plan: Plan,
): Promise<Failed | undefined> {
  const { executors, machine, target } = creation;
  const address = plan.directory;
  let actual: string;

  try {
    actual = await executors.canonical(target, address);
  } catch (error) {
    // A real-path read writes nothing, so it never claims a leftover.
    return executorFailure(error, target.machine);
  }

  if (machine.locator(actual) === plan.directory) return undefined;

  return {
    status: 'failed',
    result: {
      status: 'error',
      type: 'worktree_failed',
      message:
        'The new worktree resolved to a different path than the decided one; automatic cleanup was refused.',
      leftDirectory: plan.directory,
    },
  };
}
