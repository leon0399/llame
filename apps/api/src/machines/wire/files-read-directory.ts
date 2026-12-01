import {
  isWalkFixedName,
  renderCollectedDirectoryParts,
  fileMediaType,
  measureReadRendering,
  resolveEndRelativeSelector,
  selectMultiRangeLines,
  selectSourceLines,
  splitSourceLines,
  MAX_RESULT_CODE_UNITS,
  type ChildDir,
  type DirEntry,
  type ReadTarget,
} from '@workspace/native-file-tools';
import type {
  Entry,
  FsReadResult,
  NativeFailureResult,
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
};

type ChildDirectoryRequest = {
  path: string;
  entry: Entry;
  budget: number;
  options?: MachineRequestOptions;
};

type ChildDirectoryResult = {
  child: ChildDir;
  remainingBudget: number;
};

export const RAW_BYTES_LIMIT = 4n * 1024n * 1024n;
const MEDIA_PROBE_LIMIT = 12n;

type ByteContent = {
  readonly bytes: Buffer;
  readonly complete: boolean;
};

function mediaTypeFromSignature(bytes: Uint8Array): string | undefined {
  const text = (start: number, end: number) =>
    Buffer.from(bytes.subarray(start, end)).toString('latin1');

  if (text(0, 5) === '%PDF-') return 'application/pdf';

  if (text(0, 8) === '\u0089PNG\r\n\u001a\n') return 'image/png';

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg';

  if (text(0, 6) === 'GIF87a' || text(0, 6) === 'GIF89a') return 'image/gif';

  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp';

  return undefined;
}

export async function readByteContent(
  session: MachineSession,
  path: string,
  limit: bigint,
  options?: MachineRequestOptions,
): Promise<ByteContent | undefined> {
  const stream = await rpc(
    session,
    (files, callOptions) =>
      files.readBytes({ path, offset: 0n, limit }, callOptions),
    options,
  );

  const chunks: Array<Buffer> = [];
  let size: bigint | undefined;

  for await (const response of stream) {
    const result = response.result;

    if (result.case === 'size') {
      size = result.value;

      continue;
    }

    if (result.case === 'failure') return undefined;

    if (result.case === 'chunk') chunks.push(Buffer.from(result.value));
  }

  if (size === undefined) return undefined;

  const bytes = Buffer.concat(chunks);

  return { bytes, complete: BigInt(bytes.byteLength) >= size };
}

export async function readMediaSignature(
  session: MachineSession,
  path: string,
  options?: MachineRequestOptions,
): Promise<string | undefined> {
  try {
    const content = await readByteContent(
      session,
      path,
      MEDIA_PROBE_LIMIT,
      options,
    );

    return content === undefined
      ? undefined
      : mediaTypeFromSignature(content.bytes);
  } catch {
    // The line read remains the compatibility path for daemons that do not
    // expose byte reads or lose the probe before the text request starts.
    return undefined;
  }
}

export function invalidUtf8Result(): NativeFailureResult {
  return {
    status: 'error',
    type: 'invalid_utf8',
    message: 'The file is not valid UTF-8 text.',
  };
}

export async function readRawFile(
  session: MachineSession,
  params: Parameters<Handler<'fs.read'>>[1],
  target: ReadTarget,
  options: MachineRequestOptions | undefined,
): Promise<FsReadResult | undefined> {
  const content = await readByteContent(
    session,
    params.path,
    RAW_BYTES_LIMIT,
    options,
  ).catch(() => undefined);

  return content === undefined || !content.complete
    ? undefined
    : renderRawRead(params, target, content.bytes);
}

export function renderRawRead(
  params: Parameters<Handler<'fs.read'>>[1],
  target: ReadTarget,
  bytes: Buffer,
): FsReadResult {
  if (mediaTypeFromSignature(bytes) !== undefined) return invalidUtf8Result();

  const source = decodeRawSource(bytes);

  if (source === undefined) return invalidUtf8Result();

  try {
    const displayPath = renderPath(params.path, params.options.displayPrefix);

    const reserveCodeUnits =
      (params.options.reserveCodeUnits ?? 0) +
      displayPath.length -
      params.path.length;

    const placed = resolveEndRelativeSelector(
      { ...target, reserveCodeUnits },
      splitSourceLines(source).length,
    );

    return renderRawSelection(params, placed, displayPath, source);
  } catch (error) {
    return rawSelectionFailure(error);
  }
}

function decodeRawSource(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return undefined;
  }
}

function renderRawSelection(
  params: Parameters<Handler<'fs.read'>>[1],
  target: ReadTarget,
  displayPath: string,
  source: string,
): FsReadResult {
  const selected =
    target.ranges === undefined
      ? selectSourceLines(source, target, fileMediaType(params.path))
      : selectMultiRangeLines(source, target);

  const result = { ...selected, path: displayPath };

  return measureReadRendering(result) >
    Math.min(
      MAX_RESULT_CODE_UNITS - (params.options.reserveCodeUnits ?? 0),
      16_000,
    )
    ? {
        status: 'error',
        type: 'representation_too_large',
        message: 'The rendered read exceeds the 16 000-unit result bound.',
      }
    : result;
}

function rawSelectionFailure(error: unknown): NativeFailureResult {
  const errorType =
    error instanceof Object && 'type' in error ? error.type : undefined;

  return {
    status: 'error',
    type:
      errorType === 'invalid_selector' || errorType === 'invalid_input'
        ? errorType
        : 'invalid_selector',
    message: error instanceof Error ? error.message : String(error),
  };
}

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

async function readDirectoryEntries(
  session: MachineSession,
  path: string,
  limit: number,
  options?: MachineRequestOptions,
): Promise<DirectoryItems> {
  const entries: Array<Entry> = [];
  let total = 0;

  for (let offset = 0; offset < limit; offset += 1000) {
    const response = await rpc(
      session,
      (files, callOptions) =>
        files.listDirectory(
          { path, offset, limit: Math.min(1000, limit - offset) },
          callOptions,
        ),
      options,
    );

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

async function collectChildDirectory(
  session: MachineSession,
  request: ChildDirectoryRequest,
): Promise<{ child: ChildDir; remainingBudget: number }> {
  const { path, entry, budget, options } = request;

  if (budget <= 0) return emptyChild(entry.name, 0);

  const childPath = `${path.replace(/\/$/u, '')}/${entry.name}`;
  const first = await readDirectoryEntries(session, childPath, 1, options);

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

  const contents =
    first.entries.length === first.total
      ? first
      : await readDirectoryEntries(session, childPath, first.total, options);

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

async function collectChildDirectories(
  session: MachineSession,
  path: string,
  root: DirectoryItems,
  options?: MachineRequestOptions,
): Promise<Array<ChildDir>> {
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
  const root = await readDirectoryEntries(
    session,
    request.path,
    MAX_TREE_ENTRIES + 1,
    request.options,
  );

  if (root.total > MAX_TREE_ENTRIES) {
    return {
      status: 'error',
      type: 'directory_too_large',
      message: `Directory contains ${root.total} entries, exceeding the ${MAX_TREE_ENTRIES} entry budget.`,
      count: root.total,
    };
  }

  const children = await collectChildDirectories(
    session,
    request.path,
    root,
    request.options,
  );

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
