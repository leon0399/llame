import { type GitInspectSuccess } from '@workspace/machine-protocol';

import { type ExecutorTarget } from '../machines/executor-git.service';
import { derivedDisplayName } from '../repositories/display-name';
import { canonicalOrigin } from '../repositories/remote';
import { RepositoriesRepository } from '../repositories/repositories.repository';
import { type WorktreeGit } from './types';
import { requireDerivedPermission } from './workspace-binding';
import {
  defaultWorktreeBase,
  generatedWorktreeName,
  WORKTREE_NAME_ATTEMPTS,
  worktreeDirectory,
  type WorktreeName,
} from './workspace-worktree';
import { type Creation } from './workspace-worktree-entry';
import { type Failed } from './workspace-worktree-failure';

export type Plan = {
  readonly mainClone: string;
  readonly mainPath: string;
  readonly copySource: string;
  readonly directory: string;
  readonly branch: string;
  readonly baseRef: string | undefined;
};

export async function planWorktree(
  creation: Creation,
  inspection: GitInspectSuccess,
): Promise<Plan | Failed> {
  const { executors, target, worktree } = creation;
  const roots = decideRoots(creation, inspection);

  if ('status' in roots) return roots;

  const { mainClone, mainPath, copySource } = roots;

  const directoryAt = await placement(
    creation,
    inspection,
    mainClone,
    mainPath,
  );

  const name = await chosenName(executors, target, directoryAt, worktree.name);

  if ('status' in name) return name;

  const decided = await decidedDirectory(creation, name, directoryAt);

  if ('status' in decided) return decided;

  return {
    mainClone,
    mainPath,
    copySource,
    directory: decided.directory,
    branch: name.branch,
    baseRef: worktree.baseRef ?? inspection.head ?? undefined,
  };
}

function decideRoots(
  creation: Creation,
  inspection: GitInspectSuccess,
):
  | {
      readonly mainClone: string;
      readonly mainPath: string;
      readonly copySource: string;
    }
  | Failed {
  const { context, machine, worktree } = creation;

  const mainAddress = inspection.linked
    ? (inspection.mainWorktree ?? inspection.toplevel)
    : inspection.toplevel;

  const mainClone = machine.locator(mainAddress);

  if (mainClone !== worktree.canonical) {
    const rejection = requireDerivedPermission(
      context,
      'main_clone',
      mainClone,
    );

    if (rejection !== undefined) return { status: 'failed', result: rejection };
  }

  const copySource = machine.locator(inspection.toplevel);

  if (copySource !== worktree.canonical && copySource !== mainClone) {
    const rejection = requireDerivedPermission(
      context,
      'copy_source',
      copySource,
    );

    if (rejection !== undefined) return { status: 'failed', result: rejection };
  }

  return { mainClone, mainPath: machine.pathOf(mainAddress), copySource };
}

async function decidedDirectory(
  creation: Creation,
  name: WorktreeName,
  directoryAt: (slug: string) => string,
): Promise<{ readonly directory: string } | Failed> {
  const { context, executors, machine, target } = creation;

  const address = await executors.canonicalTarget(
    target,
    directoryAt(name.slug),
  );

  const directory = machine.locator(address);

  const rejection = requireDerivedPermission(
    context,
    'worktree_directory',
    directory,
  );

  return rejection === undefined
    ? { directory }
    : { status: 'failed', result: rejection };
}

async function placement(
  creation: Creation,
  inspection: GitInspectSuccess,
  mainClone: string,
  mainPath: string,
): Promise<(slug: string) => string> {
  const { context, machine, worktree } = creation;

  const source = await context.tenantDb.runAs(context.userId, async (db) => {
    const catalog = new RepositoriesRepository(db);

    const row = await catalog.findCheckoutByPath(
      context.userId,
      worktree.authority.executorId,
      mainClone,
    );

    const repository =
      row === undefined
        ? undefined
        : await catalog.findRepository(context.userId, row.repositoryId);

    const parent =
      row?.kind === 'worktree' && row.parentCheckoutId !== null
        ? await catalog.findCheckout(context.userId, row.parentCheckoutId)
        : undefined;

    const recordedBase =
      row?.kind === 'main' ? row.worktreeBase : (parent?.worktreeBase ?? null);

    return {
      base:
        recordedBase === null
          ? defaultWorktreeBase(mainPath)
          : machine.pathOf(recordedBase),
      displayName:
        repository?.displayName ??
        derivedDisplayName(canonicalOrigin(inspection.remotes), mainPath),
    };
  });

  return (slug: string) =>
    machine.locator(worktreeDirectory(source.base, source.displayName, slug));
}

export async function chosenName(
  executors: WorktreeGit,
  target: ExecutorTarget,
  directoryAt: (slug: string) => string,
  supplied: WorktreeName | undefined,
): Promise<WorktreeName | Failed> {
  if (supplied !== undefined) {
    return (await executors.exists(target, directoryAt(supplied.slug)))
      ? failed('A worktree directory with that name already exists.')
      : supplied;
  }

  for (let attempt = 0; attempt < WORKTREE_NAME_ATTEMPTS; attempt += 1) {
    const candidate = generatedWorktreeName();

    if (!(await executors.exists(target, directoryAt(candidate.slug))))
      return candidate;
  }

  return failed('No free worktree name was found.');
}

function failed(message: string): Failed {
  return {
    status: 'failed',
    result: { status: 'error', type: 'worktree_failed', message },
  };
}
