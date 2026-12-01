import { type Checkout } from '../db/schema';
import { type Db } from '../db/tenant-db.service';
import { WorkspaceBindingRepository } from '../chats/workspace-binding.repository';
import { RepositoriesRepository } from '../repositories/repositories.repository';
import { RunEventsRepository } from '../runs/runs-repository';
import { adoptSource } from './workspace-worktree-adoption';
import {
  type Creation,
  type Plan,
  type WorktreeOutcome,
} from './workspace-worktree-entry';
import { type PathUseHandles } from './workspace-worktree-path-uses';

export class Rollback extends Error {
  constructor(readonly outcome: Failed) {
    super('The worktree entry rolled back.');
  }
}

type Failed = {
  readonly status: 'failed';
  readonly result: {
    readonly status: 'error';
    readonly type: string;
    readonly message: string;
    readonly leftDirectory?: string;
  };
};

function failed(message: string): Failed {
  return {
    status: 'failed',
    result: { status: 'error', type: 'worktree_failed', message },
  };
}

export type Commit = Creation & {
  readonly inspection: NonNullable<
    Awaited<ReturnType<Creation['executors']['inspect']>>
  > & {
    readonly status: 'ok';
  };
  readonly plan: Plan;
  readonly pathUses: PathUseHandles;
  readonly leaseBaseRef: string;
  readonly baseCommit: string;
};

/** Commits catalog, lease, binding, and the native result in one transaction. */
export async function commitWorktree(
  db: Db,
  commit: Commit,
): Promise<WorktreeOutcome> {
  const catalog = new RepositoriesRepository(db);

  const source = await adoptSource(catalog, {
    ownerUserId: commit.context.userId,
    executorId: commit.worktree.authority.executorId,
    mainClone: commit.plan.mainClone,
    mainPath: commit.plan.mainPath,
    inspection: commit.inspection,
  });

  if (source === undefined)
    throw new Rollback(
      failed('The source clone cannot be recorded in this repository catalog.'),
    );

  const created = await recordCreated(catalog, commit, source);
  await catalog.createLease({
    ownerUserId: commit.context.userId,
    chatId: commit.context.chatId,
    checkoutId: created.id,
    baseRef: commit.leaseBaseRef,
    baseCommit: commit.baseCommit,
  });

  return bindWorktree(db, commit);
}

async function recordCreated(
  catalog: RepositoriesRepository,
  commit: Commit,
  source: {
    readonly main: Checkout;
    readonly repository: { readonly id: string };
  },
): Promise<Checkout> {
  const created = await catalog.createCheckout({
    ownerUserId: commit.context.userId,
    repositoryId: source.repository.id,
    executorId: commit.worktree.authority.executorId,
    path: commit.plan.directory,
    kind: 'worktree',
    parentCheckoutId: source.main.id,
    branch: commit.plan.branch,
    origin: 'created',
  });

  if (created === undefined)
    throw new Rollback(failed('This worktree path is already recorded.'));

  return created;
}

async function bindWorktree(db: Db, commit: Commit): Promise<WorktreeOutcome> {
  const { context, worktree, runId } = commit;
  const binding = await new WorkspaceBindingRepository(db).enter({
    chatId: context.chatId,
    ownerUserId: context.userId,
    runId,
    deliverySequence: context.nativeDeliverySequence,
    attemptId: context.attemptId,
    executorId: worktree.authority.executorId,
    root: commit.plan.directory,
  });

  if (binding.status === 'fence_lost')
    throw new Rollback({
      status: 'failed',
      result: {
        status: 'error',
        type: 'executor_unavailable',
        message:
          'The Workspace binding was superseded; the worktree directory remains on disk.',
        leftDirectory: commit.plan.directory,
      },
    });

  return settleWorktree(db, commit, binding.status, binding.generation);
}

async function settleWorktree(
  db: Db,
  commit: Commit,
  status: 'bound' | 'switched' | 'unchanged',
  generation: number,
): Promise<WorktreeOutcome> {
  const worktree = {
    path: commit.plan.directory,
    branch: commit.plan.branch,
    baseCommit: commit.baseCommit,
  };

  await new RunEventsRepository(db).append(commit.runId, 'native.result', {
    toolCallId: commit.toolCallId,
    result: { status: 'success', root: commit.plan.directory, worktree },
  });

  return {
    status,
    root: commit.plan.directory,
    generation,
    worktree,
  };
}
