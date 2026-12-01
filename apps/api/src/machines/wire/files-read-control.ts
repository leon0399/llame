import {
  EntryKind,
  FileFailureReason,
  type GetEntryResponse,
  type ListDirectoryResponse,
  type FsListResult,
  type FsStatResult,
} from '@workspace/machine-protocol';

import type { Handler } from './index.js';
import { failure, mapEntryKind, rpc } from './files-common.js';

export const statHandler: Handler<'fs.stat'> = async (
  session,
  params,
  options,
) => {
  const response = await rpc(
    session,
    (files, callOptions) =>
      options?.controlRead === true
        ? files.getEntryControl({ path: params.path }, callOptions)
        : files.getEntry(
            { path: params.path, executionPathAck: undefined },
            callOptions,
          ),
    options,
  );

  return statResult(response);
};

function statResult(response: GetEntryResponse): FsStatResult {
  if (response.result.case === 'failure') {
    if (response.result.value.reason === FileFailureReason.NOT_FOUND)
      return { kind: 'missing', isLink: false };

    throw new Error(response.result.value.message);
  }

  if (response.result.case !== 'entry')
    throw new Error('File entry response did not contain an entry.');

  const entry = response.result.value;

  const kind: FsStatResult['kind'] =
    entry.kind === EntryKind.FILE
      ? 'file'
      : entry.kind === EntryKind.DIRECTORY
        ? 'directory'
        : 'other';

  const stat = {
    kind,
    realPath: entry.canonicalPath ?? entry.name,
    isLink: entry.kind === EntryKind.SYMLINK,
  };

  return entry.size === undefined
    ? stat
    : { ...stat, size: Number(entry.size) };
}

export const listHandler: Handler<'fs.list'> = async (
  session,
  params,
  options,
) => {
  const response = await rpc(
    session,
    (files, callOptions) =>
      options?.controlRead === true
        ? files.listDirectoryControl(
            { path: params.path, offset: 0, limit: 1000 },
            callOptions,
          )
        : files.listDirectory(
            {
              path: params.path,
              offset: 0,
              limit: 1000,
              executionPathAck: params.executionPathAck,
            },
            callOptions,
          ),
    options,
  );

  return listResult(response);
};

function listResult(response: ListDirectoryResponse): FsListResult {
  if (response.result.case === 'failure') {
    return (
      failure(response.result.value) ?? {
        status: 'error',
        type: 'executor_unavailable',
        message: 'Directory listing failed.',
      }
    );
  }

  if (response.result.case !== 'directory')
    throw new Error('Directory response did not contain a listing.');

  const directory = response.result.value;

  return {
    entries: directory.entries.map((entry) => ({
      name: entry.name,
      kind: mapEntryKind(entry.kind),
    })),
    totalCount: directory.total,
    truncated: directory.entries.length < directory.total,
  };
}
