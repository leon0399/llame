import {
  applySelectorSuffix,
  fileMediaType,
  outlineReader,
  measureReadRendering,
  resolveEndRelativeSelector,
  selectMultiRangeLines,
  selectSourceLines,
  MAX_RESULT_CODE_UNITS,
  type ReadSuccess,
  type ReadTarget,
} from '@workspace/native-file-tools';
import type {
  Entry,
  ExecutionPathAck,
  FsReadResult,
  ReadLinesResponse,
  NativeFailureResult,
} from '@workspace/machine-protocol';
import { EntryKind, MachineProtocolError } from '@workspace/machine-protocol';
import type { Handler } from './index.js';
import type {
  MachineRequestOptions,
  MachineSession,
} from '../machine-session.js';
import {
  failure,
  isNativeFailure,
  isNativeFailureType,
  READ_WINDOW_LINES,
  renderPath,
  rpc,
} from './files-common.js';
import {
  invalidUtf8Result,
  readMediaSignature,
  readRawFile,
} from './files-read-raw.js';
import { listDirectory } from './files-read-directory.js';
import { suggestMissingPath } from './files-read-suggestions.js';

type ReadWindowRequest = { path: string; start: number; limit: number };

type PathAck = Pick<ExecutionPathAck, 'epoch' | 'evidenceId'>;

type ReadRangeRequest = {
  readonly session: MachineSession;
  readonly request: ReadWindowRequest;
  readonly options?: MachineRequestOptions;
  readonly sent?: boolean;
  readonly executionPathAck?: PathAck;
};

type ResolveReadTargetRequest = {
  readonly session: MachineSession;
  readonly path: string;
  readonly target: ReadTarget;
  readonly options?: MachineRequestOptions;
  readonly executionPathAck?: PathAck;
};

type ReadTextFileRequest = {
  readonly session: MachineSession;
  readonly params: Parameters<Handler<'fs.read'>>[1];
  readonly target: ReadTarget;
  readonly options?: MachineRequestOptions;
  readonly executionPathAck?: PathAck;
};

type ReadWindow = {
  lines: Array<string>;
  count: number;
  ending: string;
  truncated: boolean;
};

type TextReadRequest = {
  path: string;
  params: Parameters<Handler<'fs.read'>>[1];
  target: ReadTarget;
  lines: Array<string>;
  ending: string;
  lineOffset: number;
  lineCount: number;
  windowTruncated: boolean;
};

type SelectedReadWindow = {
  lines: Array<string>;
  ending: string;
  target: ReadTarget;
  lineOffset: number;
  lineCount: number;
  windowTruncated: boolean;
};

async function getEntry(
  session: MachineSession,
  path: string,
  options?: MachineRequestOptions,
  executionPathAck?: PathAck,
): Promise<Entry | NativeFailureResult> {
  const response = await rpc(
    session,
    (files, callOptions) =>
      options?.controlRead === true
        ? files.getEntryControl({ path }, callOptions)
        : files.getEntry(
            { path, executionPathAck: executionPathAck ?? undefined },
            callOptions,
          ),
    options,
  );

  if (response.result.case === 'failure') {
    return (
      failure(response.result.value) ?? {
        status: 'error',
        type: 'executor_unavailable',
        message: 'File entry could not be read.',
      }
    );
  }

  if (response.result.case !== 'entry') {
    throw new Error('File entry response did not contain an entry.');
  }

  return response.result.value;
}

export async function readRange({
  session,
  request,
  options,
  sent = false,
  executionPathAck,
}: ReadRangeRequest): Promise<ReadWindow | NativeFailureResult> {
  const { path, start, limit } = request;

  const response = await rpc(
    session,
    (files, callOptions) =>
      options?.controlRead === true
        ? files.readLinesControl(
            { path, startLine: start, limit, maxBytes: 4n * 1024n * 1024n },
            callOptions,
          )
        : files.readLines(
            {
              path,
              startLine: start,
              limit,
              maxBytes: 4n * 1024n * 1024n,
              executionPathAck: executionPathAck ?? undefined,
            },
            callOptions,
          ),
    options,
    sent,
  );

  return readLinesResult(response);
}

function readLinesResult(
  response: ReadLinesResponse,
): ReadWindow | NativeFailureResult {
  if (response.result.case === 'failure') {
    return (
      failure(response.result.value) ?? {
        status: 'error',
        type: 'executor_unavailable',
        message: 'File lines could not be read.',
      }
    );
  }

  if (response.result.case !== 'lines')
    throw new Error('File lines response did not contain lines.');

  const lines = response.result.value;

  return {
    lines: lines.lines,
    count: lines.lineCount,
    ending: lines.lineEnding || '\n',
    truncated: lines.truncated,
  };
}

function shiftTarget(target: ReadTarget, offset: number): ReadTarget {
  return {
    ...target,
    offset: target.offset - offset,
    ...(target.ranges !== undefined && {
      ranges: target.ranges.map((range) => ({
        ...range,
        offset: range.offset - offset,
      })),
    }),
    ...(target.expandedRanges !== undefined && {
      expandedRanges: target.expandedRanges.map((range) => ({
        ...range,
        offset: range.offset - offset,
      })),
    }),
  };
}

async function resolveReadTarget({
  session,
  path,
  target,
  options,
  executionPathAck,
}: ResolveReadTargetRequest): Promise<ReadTarget | NativeFailureResult> {
  if (target.pending === undefined) return target;

  const count = await readRange({
    session,
    request: { path, start: 1, limit: 1 },
    options,
    executionPathAck,
  });

  if (isNativeFailure(count)) return count;

  return resolveEndRelativeSelector(target, count.count);
}

function readWindowBounds(target: ReadTarget) {
  const intervals = target.expandedRanges ?? target.ranges;
  const requestedStart = intervals?.[0]?.offset ?? target.offset;

  const lineOffset = target.raw
    ? requestedStart
    : Math.max(0, requestedStart - 1);

  const end = intervals
    ? Math.max(...intervals.map((range) => range.offset + range.limit))
    : target.offset + (target.limit ?? READ_WINDOW_LINES);

  const requestedLines =
    target.limit === undefined && target.ranges === undefined
      ? READ_WINDOW_LINES
      : end - lineOffset + (target.raw ? 0 : 1);

  return {
    lineOffset,
    requestedLines,
    limit: Math.min(requestedLines, READ_WINDOW_LINES),
  };
}

async function readAllLines({
  session,
  path,
  target: requestedTarget,
  options,
  executionPathAck,
}: ResolveReadTargetRequest): Promise<
  SelectedReadWindow | NativeFailureResult
> {
  const target = await resolveReadTarget({
    session,
    path,
    target: requestedTarget,
    options,
    executionPathAck,
  });

  if (isNativeFailure(target)) return target;

  const bounds = readWindowBounds(target);

  const window = await readRange({
    session,
    request: { path, start: bounds.lineOffset + 1, limit: bounds.limit },
    options,
    executionPathAck,
  });

  if (isNativeFailure(window)) return window;

  return {
    lines: window.lines,
    ending: window.ending,
    target: shiftTarget(target, bounds.lineOffset),
    lineOffset: bounds.lineOffset,
    lineCount: window.count,
    windowTruncated: bounds.requestedLines > bounds.limit || window.truncated,
  };
}

function shiftLineRange(
  range: { startLine: number; endLine: number } | null,
  offset: number,
) {
  return range === null
    ? null
    : {
        startLine: range.startLine + offset,
        endLine: range.endLine + offset,
      };
}

function rebaseReadRanges(result: ReadSuccess, offset: number): ReadSuccess {
  if ('shownRange' in result) {
    return {
      ...result,
      requestedRange: shiftLineRange(result.requestedRange, offset),
      shownRange: shiftLineRange(result.shownRange, offset),
    };
  }

  return {
    ...result,
    requestedRanges: result.requestedRanges.map((range) =>
      shiftLineRange(range, offset)!,
    ),
    shownRanges: result.shownRanges.map((range) =>
      shiftLineRange(range, offset)!,
    ),
  };
}

function rebaseReadResult(
  result: ReadSuccess,
  request: TextReadRequest,
  displayPath: string,
): ReadSuccess {
  const { target, lines, lineOffset, lineCount, windowTruncated } = request;

  const content =
    result.representation === 'raw'
      ? result.content
      : result.content.replaceAll(
          /^(\d+): /gmu,
          (_match, number: string) => `${Number(number) + lineOffset}: `,
        );

  const truncated =
    result.truncated ||
    windowTruncated ||
    (target.limit === undefined &&
      target.ranges === undefined &&
      lineOffset + lines.length < lineCount);

  const shifted = {
    ...result,
    path: displayPath,
    content,
    ...(result.representation !== 'outline' && { lineCount }),
    truncated,
    ...((result.nextOffset !== undefined || truncated) && {
      nextOffset: (result.nextOffset ?? lines.length) + lineOffset,
    }),
  };

  return rebaseReadRanges(shifted, lineOffset);
}

async function selectReadContent(
  request: TextReadRequest,
): Promise<FsReadResult> {
  const { path, params, target, lines, ending } = request;
  const source = lines.map((line) => `${line}${ending}`).join('');
  const displayPath = renderPath(path, params.options.displayPrefix);

  const reserveCodeUnits =
    (params.options.reserveCodeUnits ?? 0) + displayPath.length - path.length;

  const resolved = resolveEndRelativeSelector(
    { ...target, reserveCodeUnits },
    lines.length,
  );

  const selected = target.outline
    ? await outlineReader(fileMediaType(path))(lines, resolved)
    : target.ranges !== undefined
      ? selectMultiRangeLines(source, resolved)
      : selectSourceLines(source, resolved, fileMediaType(path));

  return rebaseReadResult(selected, request, displayPath);
}

function exceedsReadLimit(
  result: FsReadResult,
  reserveCodeUnits: number,
): boolean {
  return (
    measureReadRendering(result) >
    Math.min(MAX_RESULT_CODE_UNITS - reserveCodeUnits, 16_000)
  );
}

async function renderTextRead(request: TextReadRequest): Promise<FsReadResult> {
  try {
    const reserveCodeUnits = request.params.options.reserveCodeUnits ?? 0;
    const result = await selectReadContent(request);

    if (exceedsReadLimit(result, reserveCodeUnits)) {
      return {
        status: 'error',
        type: 'representation_too_large',
        message: 'The rendered read exceeds the 16 000-unit result bound.',
      };
    }

    return result;
  } catch (error) {
    const errorType =
      error instanceof Object && 'type' in error ? error.type : undefined;

    return {
      status: 'error',
      type: isNativeFailureType(errorType) ? errorType : 'invalid_selector',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

async function readTextFile({
  session,
  params,
  target,
  options,
  executionPathAck,
}: ReadTextFileRequest): Promise<FsReadResult> {
  if (
    !target.raw &&
    (await readMediaSignature(session, params.path, {
      options,
      executionPathAck,
    }))
  )
    return invalidUtf8Result();

  if (target.raw) {
    const raw = await readRawFile(session, params, target, {
      options,
      executionPathAck,
    });

    if (raw !== undefined) return raw;
  }

  if (target.outline && fileMediaType(params.path) !== 'text/markdown') {
    return {
      status: 'error',
      type: 'invalid_selector',
      message:
        'The :outline member reads text/markdown content only; read this source without it.',
    };
  }

  const content = await readAllLines({
    session,
    path: params.path,
    target,
    options,
    executionPathAck,
  });

  if ('status' in content) return content;

  return renderTextRead({ ...content, path: params.path, params });
}

export const readHandler: Handler<'fs.read'> = async (
  session,
  params,
  options,
) => {
  const target = parseReadTarget(params.path, params.options.selector);

  if ('status' in target) return target;

  const entry = await getEntry(
    session,
    params.path,
    options,
    params.executionPathAck,
  );

  if (isNativeFailure(entry)) {
    return entry.type === 'not_found'
      ? readMissingPath(session, params.path, options, entry)
      : entry;
  }

  if (entry.kind === EntryKind.DIRECTORY) {
    return listDirectory(session, {
      path: params.path,
      prefix: params.options.displayPrefix,
      reserveCodeUnits: params.options.reserveCodeUnits ?? 0,
      options,
      executionPathAck: params.executionPathAck,
    });
  }

  return readTextFile({
    session,
    params,
    target,
    options,
    executionPathAck: params.executionPathAck,
  });
};

function parseReadTarget(
  path: string,
  selector: string | undefined,
): ReadTarget | NativeFailureResult {
  try {
    return applySelectorSuffix(path, selector);
  } catch (error) {
    return {
      status: 'error',
      type: 'invalid_selector',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function readMissingPath(
  session: MachineSession,
  path: string,
  options: MachineRequestOptions | undefined,
  entry: NativeFailureResult,
): Promise<FsReadResult> {
  return suggestMissingPath(session, path, options).catch((error: unknown) => {
    if (
      error instanceof MachineProtocolError &&
      error.code === 'path_not_registered'
    )
      return entry;

    throw error;
  });
}
