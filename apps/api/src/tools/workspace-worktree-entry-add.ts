import { type GitWorktreeAddResult } from '@workspace/machine-protocol';

import { addFailureOutcome, type Failed } from './workspace-worktree-failure';
import {
  settlePathUses,
  type PathUseCapability,
  type PathUseHandle,
  type PathUseHandles,
} from './workspace-worktree-path-uses';

export type WorktreeAddPlan = {
  readonly source: string;
  readonly branch: string;
  readonly baseRef: string | undefined;
  readonly copySource: string;
  readonly directory: string;
};

export async function commitProtectedWorktree<T>(input: {
  readonly commit: () => Promise<T>;
  readonly capability: PathUseCapability;
  readonly pathUses: PathUseHandles;
  readonly rootUse: PathUseHandle;
  readonly rollback: (error: unknown) => T | undefined;
}): Promise<T> {
  try {
    const outcome = await input.commit();
    await settlePathUses(input.capability, input.pathUses, false);

    return outcome;
  } catch (error) {
    await settlePathUses(input.capability, input.pathUses, true);
    await input.capability
      .markUnknown({
        ownerUserId: input.rootUse.ownerUserId,
        useId: input.rootUse.useId,
      })
      .catch(() => undefined);

    const rolledBack = input.rollback(error);

    if (rolledBack !== undefined) return rolledBack;

    throw error;
  }
}

export async function dispatchWorktreeAdd(input: {
  readonly plan: WorktreeAddPlan;
  readonly recordAttempt: () => Promise<Failed | undefined>;
  readonly admitPathUses: () => Promise<PathUseHandles | Failed>;
  readonly worktreeAdd: (
    plan: WorktreeAddPlan & {
      readonly sourceUse: PathUseHandles[0]['ack'];
      readonly copySourceUse: PathUseHandles[1]['ack'];
      readonly destinationUse: PathUseHandles[2]['ack'];
    },
  ) => Promise<GitWorktreeAddResult>;
  readonly settlePathUses: (
    handles: PathUseHandles,
    unknown: boolean,
  ) => Promise<void>;
  readonly transportFailure: (error: unknown) => Failed;
  readonly refuseElsewhere: () => Promise<Failed | undefined>;
  readonly settledFailure: (failure: Failed) => Promise<Failed>;
}): Promise<
  { readonly head: string; readonly pathUses: PathUseHandles } | Failed
> {
  const guarded = await input.recordAttempt();

  if (guarded !== undefined) return guarded;

  const pathUses = await input.admitPathUses();

  if ('status' in pathUses) return pathUses;

  let added: GitWorktreeAddResult;

  try {
    added = await input.worktreeAdd({
      ...input.plan,
      sourceUse: pathUses[0].ack,
      copySourceUse: pathUses[1].ack,
      destinationUse: pathUses[2].ack,
    });
  } catch (error) {
    await input.settlePathUses(pathUses, true);

    return input.settledFailure(input.transportFailure(error));
  }

  if (added.status === 'error') {
    await input.settlePathUses(pathUses, false);

    return input.settledFailure(addFailureOutcome(added, input.plan.directory));
  }

  const refused = await input.refuseElsewhere();

  if (refused === undefined) return { head: added.head, pathUses };

  await input.settlePathUses(pathUses, true);

  return input.settledFailure(refused);
}
