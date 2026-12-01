import { chosenName } from './workspace-worktree-entry-planning';
import { type GitWorktreeAddResult } from '@workspace/machine-protocol';

import { WorkspaceBindingRepository } from '../chats/workspace-binding.repository';
import { type Checkout, type Repository } from '../db/schema';
import { type Db, type TenantRunner } from '../db/tenant-db.service';
import { type ExecutorTarget } from '../machines/executor-git.service';
import { RepositoriesRepository } from '../repositories/repositories.repository';
import { type ExecutionPathAdmissionService } from '../execution-paths/execution-path-admission.service';
import { type ToolErrorResult, type WorktreeGit } from './types';
import {
  admitThreePathUses,
  settlePathUses,
  type PathUseHandles,
} from './workspace-worktree-path-uses';
import { gitFailureOutcome, worktreeFailed } from './workspace-worktree-entry';
import {
  addFailureOutcome,
  executorFailure,
  type Failed,
} from './workspace-worktree-failure';
import {
  defaultWorktreeBase,
  worktreeDirectory,
  type WorktreeName,
} from './workspace-worktree';

/*
 * The Run-free worktree creation of a chat start (openspec `chat-start-location`,
 * design D9 steps 5 and 6).
 *
 * `enter_workspace` fuses its ordered decisions, its durable attempt, its add,
 * and its Run-fenced binding into one call. A create request has no Run and no
 * tool call, so this module keeps the decisions and the add and replaces the
 * fence with the create request's own authority: the session lock the caller
 * holds, the creation lease, and the first bound root. The decision ORDER is the
 * entry's, unchanged: the submitted source clone is already decided by the
 * caller, and this one inspects it, decides the main tree git reports, chooses
 * the name, and decides the canonical worktree directory — each before the
 * write it guards.
 *
 * The source is always a registered `main` checkout, so adoption never runs and
 * the placement reads that row's own base and display name. There is no removal
 * path: a creation that fails after the add leaves the directory for the owner
 * to delete, because a half-failed sequence is not the server's to clean up.
 */

/** The trusted, Run-free context of a chat-creation worktree. */
export type CreationEntryContext = {
  readonly tenantDb: TenantRunner;
  readonly userId: string;
  readonly chatId: string;
  readonly executionPaths: Pick<
    ExecutionPathAdmissionService,
    'admitChatCreation' | 'markUnknown' | 'settleConfirmed'
  >;
};

type ChatCreationPathUseHandles = PathUseHandles;

/** The registered source a creation worktree branches from. */
export type CreationSource = {
  /** The `main` checkout the resolution selected. */
  readonly checkout: Checkout;
  readonly repository: Repository;
};

/** What one creation entry decides and writes. */
export type CreationWorktreeInput = {
  readonly target: ExecutorTarget;
  readonly source: CreationSource;
  /** The canonical address of the source clone, already decided. */
  readonly canonical: string;
  readonly name: WorktreeName | undefined;
  readonly baseRef: string | undefined;
  /**
   * One server-derived address under the `enter_workspace` group. The creation
   * step records every decision it makes; a rejection ends the plan before the
   * write it guards.
   */
  readonly decide: (
    kind: 'main_clone' | 'copy_source' | 'worktree_directory',
    address: string,
  ) => ToolErrorResult | undefined;
};

/** The decided source, directory, and branch of one creation, before any write. */
export type CreationPlan = {
  readonly mainClone: string;
  /** The selected Checkout root whose included files the add copies. */
  readonly copySource: string;
  readonly directory: string;
  readonly branch: string;
  /** The source HEAD the inspection read, for the lease when no base ref is named. */
  readonly sourceHead: string | undefined;
};

/** What one creation worktree did: a bound root, a conflict, or a failure. */
export type CreationWorktreeOutcome =
  | { readonly status: 'failed'; readonly result: ToolErrorResult }
  | { readonly status: 'conflict' }
  | {
      readonly status: 'bound';
      readonly root: string;
      readonly worktree: { path: string; branch: string; baseCommit: string };
    };

/** The bind step refused because the Chat already holds a message or a root. */
class CreationConflict extends Error {
  constructor() {
    super('The chat was bound by another writer.');
  }
}

type CreationRun = {
  readonly input: CreationWorktreeInput;
  readonly executors: WorktreeGit;
};

/**
 * The ordered decisions of one creation worktree, before any write. Nothing is
 * written and no directory is removed; a rejection leaves only the decision it
 * refused.
 */
export async function planCreationWorktree(
  executors: WorktreeGit,
  input: CreationWorktreeInput,
): Promise<CreationPlan | Failed> {
  const creation: CreationRun = { input, executors };

  try {
    return await decidePlan(creation);
  } catch (error) {
    return executorFailure(error, input.target.machine);
  }
}

async function decidePlan(
  creation: CreationRun,
): Promise<CreationPlan | Failed> {
  const { executors, input } = creation;
  const inspection = await executors.inspect(input.target, input.canonical);

  if (inspection.status === 'error') return gitFailureOutcome(inspection);

  const mainClone = inspection.linked
    ? (inspection.mainWorktree ?? inspection.toplevel)
    : inspection.toplevel;

  if (mainClone !== input.canonical) {
    const rejection = input.decide('main_clone', mainClone);

    if (rejection !== undefined) {
      return { status: 'failed', result: rejection };
    }
  }

  const copySource = inspection.toplevel;

  const copyRejection = decideCopySource(input, copySource, mainClone);

  if (copyRejection !== undefined) return copyRejection;

  const name = await chosenName(
    executors,
    input.target,
    (slug) => creationDirectoryAt(creation, mainClone, slug),
    input.name,
  );

  if ('status' in name) return name;

  const directory = await executors.canonicalTarget(
    input.target,
    creationDirectoryAt(creation, mainClone, name.slug),
  );

  const rejection = input.decide('worktree_directory', directory);

  if (rejection !== undefined) return { status: 'failed', result: rejection };

  return {
    mainClone,
    copySource,
    directory,
    branch: name.branch,
    sourceHead: inspection.head ?? undefined,
  };
}

/**
 * The selected Checkout root supplies the environment files. A root that equals
 * the canonical clone or the main clone is already decided; any other (a
 * subdirectory of a linked worktree) needs its own decision before the copy.
 */
function decideCopySource(
  input: CreationWorktreeInput,
  copySource: string,
  mainClone: string,
): Failed | undefined {
  if (copySource === input.canonical || copySource === mainClone)
    return undefined;
  const rejection = input.decide('copy_source', copySource);

  return rejection === undefined
    ? undefined
    : { status: 'failed', result: rejection };
}

/** The canonical directory of one slug, on the source row's executor. */
function creationDirectoryAt(
  creation: CreationRun,
  mainClone: string,
  slug: string,
): string {
  const { executors, input } = creation;

  const base =
    input.source.checkout.worktreeBase === null
      ? defaultWorktreeBase(executors.executorPath(input.target, mainClone))
      : executors.executorPath(
          input.target,
          input.source.checkout.worktreeBase,
        );

  return executors.address(
    input.target,
    worktreeDirectory(base, input.source.repository.displayName, slug),
  );
}

/**
 * The one mutation and the one transaction of a creation worktree: the add, the
 * Worktree checkout row, its lease, and the Chat's first bound root. A conflict
 * rolls every row back and answers 409 at the route; a failure rolls back and
 * answers the status its cause names.
 */
export async function addCreationWorktree(
  context: CreationEntryContext,
  executors: WorktreeGit,
  input: CreationWorktreeInput,
  plan: CreationPlan,
): Promise<CreationWorktreeOutcome> {
  try {
    const added = await addWorktree(context, executors, input, plan);

    if ('status' in added) return added;

    return await commitCreation({
      context,
      input,
      plan,
      baseCommit: added.head,
      pathUses: added.pathUses,
    });
  } catch (error) {
    if (error instanceof CreationConflict) return { status: 'conflict' };

    if (error instanceof RollbackError) return error.outcome;

    return executorFailure(error, input.target.machine);
  }
}

/** The settled failure a commit transaction rolls back to. */
class RollbackError extends Error {
  constructor(
    readonly outcome: {
      readonly status: 'failed';
      readonly result: ToolErrorResult;
    },
  ) {
    super('The creation commit rolled back.');
  }
}

/** The one mutation of the entry, and the leftover it can claim. */
async function addWorktree(
  context: CreationEntryContext,
  executors: WorktreeGit,
  input: CreationWorktreeInput,
  plan: CreationPlan,
): Promise<
  | { readonly head: string; readonly pathUses: ChatCreationPathUseHandles }
  | Failed
> {
  const pathUses = await admitCreationPathUses(context, executors, input, plan);

  if ('status' in pathUses) return pathUses;

  let added: GitWorktreeAddResult;

  try {
    added = await executors.worktreeAdd(input.target, {
      source: plan.mainClone,
      branch: plan.branch,
      ...(input.baseRef !== undefined && { baseRef: input.baseRef }),
      copySource: plan.copySource,
      directory: plan.directory,
      sourceUse: pathUses[0].ack,
      copySourceUse: pathUses[1].ack,
      destinationUse: pathUses[2].ack,
    });
  } catch (error) {
    await settlePathUses(context.executionPaths, pathUses, true);

    return executorFailure(error, input.target.machine, plan.directory);
  }

  if (added.status === 'error') {
    await settlePathUses(context.executionPaths, pathUses, false);

    return addFailureOutcome(added, plan.directory);
  }

  return { head: added.head, pathUses };
}

async function admitCreationPathUses(
  context: CreationEntryContext,
  executors: WorktreeGit,
  input: CreationWorktreeInput,
  plan: CreationPlan,
): Promise<ChatCreationPathUseHandles | Failed> {
  const admit = (address: string, fileOperation: boolean) =>
    context.executionPaths.admitChatCreation({
      ownerUserId: context.userId,
      chatId: context.chatId,
      machineName: input.target.machine,
      canonicalPath: executors.executorPath(input.target, address),
      fileOperation,
    });

  return admitThreePathUses(context.executionPaths, admit, {
    source: plan.mainClone,
    copySource: plan.copySource,
    destination: plan.directory,
  });
}

/** The one transaction: the Worktree row, its lease, and the bound root. */
type CreationCommit = {
  readonly context: CreationEntryContext;
  readonly input: CreationWorktreeInput;
  readonly plan: CreationPlan;
  readonly baseCommit: string;
  readonly pathUses: ChatCreationPathUseHandles;
};

async function commitCreation(
  commit: CreationCommit,
): Promise<CreationWorktreeOutcome> {
  const { context, plan, baseCommit, pathUses } = commit;

  try {
    await writeCreationCommit(commit);
  } catch (error) {
    await settlePathUses(context.executionPaths, pathUses, true);

    throw error;
  }

  await settlePathUses(context.executionPaths, pathUses, false);

  return {
    status: 'bound',
    root: plan.directory,
    worktree: {
      path: plan.directory,
      branch: plan.branch,
      baseCommit,
    },
  };
}

async function writeCreationCommit(commit: CreationCommit): Promise<void> {
  const { context, input, plan, baseCommit } = commit;

  await context.tenantDb.runAs(context.userId, async (db) => {
    const created = await recordWorktree(db, context, input, plan);
    await new RepositoriesRepository(db).createLease({
      ownerUserId: context.userId,
      chatId: context.chatId,
      checkoutId: created.id,
      baseRef: input.baseRef ?? plan.sourceHead ?? baseCommit,
      baseCommit,
    });

    const binding = await new WorkspaceBindingRepository(db).bindAtCreation({
      chatId: context.chatId,
      ownerUserId: context.userId,
      executorId: input.target.executorId,
      root: plan.directory,
    });

    if (binding.status === 'conflict') throw new CreationConflict();

    if (binding.status === 'not_found') {
      throw new Error('The chat row of this creation vanished under its lock.');
    }
  });
}

/** The Worktree checkout row, or the rollback its conflict earns. */
async function recordWorktree(
  db: Db,
  context: CreationEntryContext,
  input: CreationWorktreeInput,
  plan: CreationPlan,
): Promise<Checkout> {
  const created = await new RepositoriesRepository(db).createCheckout({
    ownerUserId: context.userId,
    repositoryId: input.source.repository.id,
    executorId: input.target.executorId,
    path: plan.directory,
    kind: 'worktree',
    parentCheckoutId: input.source.checkout.id,
    branch: plan.branch,
    origin: 'created',
  });

  if (created === undefined) {
    throw new RollbackError(
      worktreeFailed('This worktree path is already recorded.'),
    );
  }

  return created;
}
