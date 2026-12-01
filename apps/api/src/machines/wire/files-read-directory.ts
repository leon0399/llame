import {
  isWalkFixedName,
  renderCollectedDirectoryParts,
  type ChildDir,
  type DirEntry,
} from '@workspace/native-file-tools';
import type {
  Entry,
  FsReadResult,
  ExecutionPathAckValue,
  ListDirectoryResponse,
} from '@workspace/machine-protocol';
import { EntryKind } from '@workspace/machine-protocol';
import type {
  MachineRequestOptions,
  MachineSession,
} from '../machine-session.js';
import type { Handler } from './index.js';
import {
  failure,
  isNativeFailure,
  isNativeFailureType,
  MAX_TREE_ENTRIES,
  renderPath,
  rpc,
} from './files-common.js';

type DirectoryItems = { entries: Array<Entry>; total: number };

type DirectoryRequest = {
  path: string;
  prefix: string;
  reserveCodeUnits: number;
  options?: MachineRequestOptions;
  executionPathAck?: ExecutionPathAckValue;
};

type ChildDirectoryRequest = {
  path: string;
  entry: Entry;
  budget: number;
  options?: MachineRequestOptions;
  executionPathAck?: ExecutionPathAckValue;
};

type DirectoryEntriesRequest = {
  readonly session: MachineSession;
  readonly path: string;
  readonly limit: number;
  readonly options?: MachineRequestOptions;
  readonly executionPathAck?: ExecutionPathAckValue;
};

type ChildDirectoryResult = {
  child: ChildDir;
  remainingBudget: number;
};

function emptyChild(
  name: string,
  remainingBudget: number,
): ChildDirectoryResult {
  return {
    child: { name, entries: [], totalCount: 0, overBudget: false },
    remainingBudget,
  } satisfies ChildDirectoryResult;
}

function toDirEntry(entry: Entry): DirEntry {
  const kind: DirEntry['kind'] =
    entry.kind === EntryKind.SYMLINK
      ? 'symlink'
      : entry.kind === EntryKind.DIRECTORY
        ? 'directory'
        : entry.kind === EntryKind.FILE
          ? 'file'
          : 'special';

  const targetKind: DirEntry['targetKind'] =
    entry.targetKind === EntryKind.DIRECTORY
      ? 'directory'
      : entry.targetKind === EntryKind.FILE
        ? 'file'
        : undefined;

  const base: Pick<DirEntry, 'name' | 'kind'> = { name: entry.name, kind };

  const withTargetKind =
    targetKind === undefined ? base : { ...base, targetKind };

  return entry.linkTarget === undefined
    ? withTargetKind
    : { ...withTargetKind, target: entry.linkTarget };
}

async function readDirectoryEntries({
  session,
  path,
  limit,
  options,
  executionPathAck,
}: DirectoryEntriesRequest): Promise<DirectoryItems> {
  const entries: Array<Entry> = [];
  let total = 0;

  for (let offset = 0; offset < limit; offset += 1000) {
    const response = await requestDirectoryPage({
      session,
      path,
      offset,
      limit: Math.min(1000, limit - offset),
      options,
      executionPathAck,
    });

    if (response.result.case === 'failure') {
      const refusal = failure(response.result.value);
      throw new Error(refusal?.message ?? 'Directory listing failed.');
    }

    if (response.result.case !== 'directory') break;

    total = response.result.value.total;
    entries.push(...response.result.value.entries);

    if (entries.length >= total || response.result.value.entries.length === 0)
      break;
  }

  return { entries, total };
}

function requestDirectoryPage({
  session,
  path,
  offset,
  limit,
  options,
  executionPathAck,
}: DirectoryEntriesRequest & {
  readonly offset: number;
}): Promise<ListDirectoryResponse> {
  return rpc(
    session,
    (files, callOptions) =>
      options?.controlRead === true
        ? files.listDirectoryControl({ path, offset, limit }, callOptions)
        : files.listDirectory(
            { path, offset, limit, executionPathAck },
            callOptions,
          ),
    options,
  );
}

async function collectChildDirectory(
  session: MachineSession,
  request: ChildDirectoryRequest,
): Promise<{ child: ChildDir; remainingBudget: number }> {
  const { path, entry, budget, options } = request;

  if (budget <= 0) return emptyChild(entry.name, 0);

  const childPath = `${path.replace(/\/$/u, '')}/${entry.name}`;
  const first = await readDirectoryEntries({
    session,
    path: childPath,
    limit: 1,
    options,
    executionPathAck: request.executionPathAck,
  });

  if (first.total > budget) {
    return {
      child: {
        name: entry.name,
        entries: [],
        totalCount: first.total,
        overBudget: true,
      },
      remainingBudget: 0,
    };
  }

  const contents = await completeChildDirectory({
    session,
    path: childPath,
    first,
    options,
    executionPathAck: request.executionPathAck,
  });

  return childResult(entry, contents, budget);
}

function childResult(entry: Entry, contents: DirectoryItems, budget: number) {
  return {
    child: {
      name: entry.name,
      entries: contents.entries.map(toDirEntry),
      totalCount: contents.total,
      overBudget: false,
    },
    remainingBudget: budget - contents.entries.length,
  };
}

function completeChildDirectory({
  session,
  path,
  first,
  options,
  executionPathAck,
}: {
  readonly session: MachineSession;
  readonly path: string;
  readonly first: DirectoryItems;
  readonly options?: MachineRequestOptions;
  readonly executionPathAck?: ExecutionPathAckValue;
}): Promise<DirectoryItems> {
  return first.entries.length === first.total
    ? Promise.resolve(first)
    : readDirectoryEntries({
        session,
        path,
        limit: first.total,
        options,
        executionPathAck,
      });
}

async function collectChildDirectories({
  session,
  path,
  root,
  options,
  executionPathAck,
}: {
  readonly session: MachineSession;
  readonly path: string;
  readonly root: DirectoryItems;
  readonly options?: MachineRequestOptions;
  readonly executionPathAck?: ExecutionPathAckValue;
}): Promise<Array<ChildDir>> {
  const children: Array<ChildDir> = [];
  let budget = MAX_TREE_ENTRIES - root.entries.length;

  for (const entry of root.entries) {
    // A walk-policy fixed-set entry renders without children.
    if (entry.kind !== EntryKind.DIRECTORY || isWalkFixedName(entry.name))
      continue;

    const collected = await collectChildDirectory(session, {
      path,
      entry,
      budget,
      options,
      executionPathAck,
    }).catch(() => emptyChild(entry.name, budget));

    children.push(collected.child);
    budget = collected.remainingBudget;
  }

  return children;
}

function renderDirectory(
  displayPath: string,
  reserveCodeUnits: number,
  root: DirectoryItems,
  children: Array<ChildDir>,
): FsReadResult {
  const rendered = renderCollectedDirectoryParts(
    displayPath,
    root.entries.map(toDirEntry),
    children,
    { displayPath, reserveCodeUnits },
  );

  if (rendered.status === 'error') {
    return {
      status: 'error',
      type: isNativeFailureType(rendered.type)
        ? rendered.type
        : 'executor_unavailable',
      message: rendered.message,
    };
  }

  return {
    status: 'success',
    kind: 'directory',
    path: displayPath,
    content: rendered.content,
    truncated: rendered.truncated,
    entryCount: rendered.entryCount,
  };
}

async function readDirectory(
  session: MachineSession,
  request: DirectoryRequest,
  displayPath: string,
): Promise<FsReadResult> {
  const root = await readDirectoryEntries({
    session,
    path: request.path,
    limit: MAX_TREE_ENTRIES + 1,
    options: request.options,
    executionPathAck: request.executionPathAck,
  });

  if (root.total > MAX_TREE_ENTRIES) {
    return {
      status: 'error',
      type: 'directory_too_large',
      message: `Directory contains ${root.total} entries, exceeding the ${MAX_TREE_ENTRIES} entry budget.`,
      count: root.total,
    };
  }

  const children = await collectChildDirectories({
    session,
    path: request.path,
    root,
    options: request.options,
    executionPathAck: request.executionPathAck,
  });

  return renderDirectory(displayPath, request.reserveCodeUnits, root, children);
}

export async function listDirectory(
  session: MachineSession,
  request: DirectoryRequest,
): Promise<FsReadResult> {
  const displayPath = renderPath(request.path, request.prefix);

  try {
    return await readDirectory(session, request, displayPath);
  } catch (error) {
    return isNativeFailure(error)
      ? error
      : {
          status: 'error',
          type: 'executor_unavailable',
          message: error instanceof Error ? error.message : String(error),
        };
  }
}
