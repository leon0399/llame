import {
  fileMediaType,
  measureReadRendering,
  resolveEndRelativeSelector,
  selectMultiRangeLines,
  selectSourceLines,
  splitSourceLines,
  MAX_RESULT_CODE_UNITS,
  type ReadTarget,
} from '@workspace/native-file-tools';
import type {
  ExecutionPathAckValue,
  FsReadResult,
  NativeFailureResult,
} from '@workspace/machine-protocol';
import type {
  MachineRequestOptions,
  MachineSession,
} from '../machine-session.js';
import type { Handler } from './index.js';
import { renderPath, rpc } from './files-common.js';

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

type ByteReadScope = {
  readonly options?: MachineRequestOptions;
  readonly executionPathAck?: ExecutionPathAckValue;
};

export async function readByteContent(
  session: MachineSession,
  path: string,
  limit: bigint,
  scope: ByteReadScope = {},
): Promise<ByteContent | undefined> {
  const stream = await rpc(
    session,
    (files, callOptions) =>
      scope.options?.controlRead === true
        ? files.readBytesControl({ path, offset: 0n, limit }, callOptions)
        : files.readBytes(
            {
              path,
              offset: 0n,
              limit,
              executionPathAck: scope.executionPathAck,
            },
            callOptions,
          ),
    scope.options,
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
  scope: ByteReadScope = {},
): Promise<string | undefined> {
  try {
    const content = await readByteContent(
      session,
      path,
      MEDIA_PROBE_LIMIT,
      scope,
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
  scope: ByteReadScope,
): Promise<FsReadResult | undefined> {
  const content = await readByteContent(
    session,
    params.path,
    RAW_BYTES_LIMIT,
    scope,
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
