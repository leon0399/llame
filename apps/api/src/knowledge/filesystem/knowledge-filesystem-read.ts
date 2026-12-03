/**
 * Byte-level reading of one already-open, already-validated Knowledge file or
 * directory: whole-buffer reads for `search()`, directory enumeration, and
 * the shared close-then-translate cleanup both rely on.
 */

import { KnowledgeFilesystemError } from './knowledge-filesystem-errors';
import {
  closeResource,
  isErrno,
  observe,
  throwIfAborted,
} from './knowledge-filesystem-io';
import type {
  KnowledgeFilesystemDirectory,
  KnowledgeFilesystemDirent,
  KnowledgeFilesystemFile,
  KnowledgeFilesystemStats,
  KnowledgeWalkOpen,
  KnowledgeWalkReadRefusal,
} from '../knowledge-filesystem';

const KNOWLEDGE_MAX_READ_CHUNK_BYTES = 64 * 1024;

/**
 * One already-open walk file: its announced size, and its bytes as they
 * arrive. A file the Space rules refuse after the open — a FIFO or a link — is
 * closed again, so the walk counts one skip and holds no handle.
 */
export async function openWalkFile(
  file: KnowledgeFilesystemFile,
  signal: AbortSignal | undefined,
): Promise<KnowledgeWalkOpen> {
  let stats: KnowledgeFilesystemStats;

  try {
    stats = await observe(file.stat(), signal);
  } catch (error) {
    await closeFileAndTranslateFailure(file, error, signal);

    return { kind: 'unreadable' };
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    await closeResource(file, signal);

    return { kind: 'unreadable' };
  }

  let closing: Promise<void> | undefined;

  const close = (): Promise<void> => {
    closing ??= file.close().catch(() => undefined);

    return closing;
  };

  return {
    size: stats.size,
    close,
    chunks: readFileChunks(file, close, signal),
  };
}

/**
 * One read of an open walk file at `position`: its byte count, or `undefined`
 * when the read failed or answered an impossible count. An aborted call keeps
 * its cancellation instead of becoming a skip.
 */
async function readWalkBytes(
  file: KnowledgeFilesystemFile,
  buffer: Buffer,
  position: number,
  signal: AbortSignal | undefined,
): Promise<number | undefined> {
  let bytesRead: number;

  try {
    ({ bytesRead } = await observe(
      file.read(buffer, 0, buffer.length, position),
      signal,
    ));
  } catch (error) {
    if (signal?.aborted) throw error;

    return undefined;
  }

  const impossible =
    !Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > buffer.length;

  return impossible ? undefined : bytesRead;
}

/**
 * One already-open file's bytes as they arrive. The handle closes when the
 * stream ends, when the consumer stops early, or when a read fails: a failure
 * after the last byte ends the stream with a refusal, so the walk counts the
 * skip instead of failing the whole call.
 */
async function* readFileChunks(
  file: KnowledgeFilesystemFile,
  close: () => Promise<void>,
  signal: AbortSignal | undefined,
): AsyncGenerator<Uint8Array | KnowledgeWalkReadRefusal> {
  let offset = 0;

  try {
    for (;;) {
      throwIfAborted(signal);
      const buffer = Buffer.allocUnsafe(KNOWLEDGE_MAX_READ_CHUNK_BYTES);
      const bytesRead = await readWalkBytes(file, buffer, offset, signal);

      if (bytesRead === undefined) {
        yield { kind: 'unreadable' };

        return;
      }

      // The end of the file, or a read that would not move it forward: either
      // way the stream is over, so no faulty count can repeat it forever.
      if (bytesRead <= 0) return;
      const next = offset + bytesRead;

      if (next <= offset) return;
      offset = next;
      yield buffer.subarray(0, bytesRead);
    }
  } finally {
    await close();
  }
}

/**
 * Read an already-open, already-validated file's whole content, up to
 * `maxBytes` + 1 (the extra byte lets the caller detect and reject overflow
 * rather than silently truncating).
 */
export async function readWholeFileBytes(
  file: KnowledgeFilesystemFile,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  const chunks: Array<Buffer> = [];
  let totalBytes = 0;

  while (totalBytes <= maxBytes) {
    throwIfAborted(signal);

    const buffer = Buffer.allocUnsafe(
      Math.min(KNOWLEDGE_MAX_READ_CHUNK_BYTES, maxBytes + 1 - totalBytes),
    );

    const result = await observe(
      file.read(buffer, 0, buffer.length, totalBytes),
      signal,
    );

    if (
      !Number.isInteger(result.bytesRead) ||
      result.bytesRead < 0 ||
      result.bytesRead > buffer.length
    ) {
      throw new KnowledgeFilesystemError('knowledge_space_unavailable');
    }

    if (result.bytesRead === 0) break;
    chunks.push(buffer.subarray(0, result.bytesRead));
    totalBytes += result.bytesRead;

    if (totalBytes > maxBytes) {
      throw new KnowledgeFilesystemError('knowledge_limit_exceeded');
    }
  }

  return Buffer.concat(chunks, totalBytes);
}

/**
 * Shared `readFile` cleanup: close the opened file (best-effort — a close
 * error only replaces an absent read failure) and translate whatever failure
 * remains into the filesystem's typed error vocabulary. Resolves silently
 * when there is nothing to translate.
 */
export async function closeFileAndTranslateFailure(
  file: KnowledgeFilesystemFile | undefined,
  error: unknown,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (file !== undefined) {
    try {
      await closeResource(file, signal);
    } catch (closeError) {
      error ??= closeError;
    }
  }

  if (error instanceof KnowledgeFilesystemError) {
    throw error;
  }

  if (isErrno(error, 'ENOENT')) {
    throw new KnowledgeFilesystemError('knowledge_not_found');
  }

  if (isErrno(error, 'ELOOP')) {
    throw new KnowledgeFilesystemError('knowledge_path_invalid');
  }

  if (error !== undefined) {
    throw new KnowledgeFilesystemError('knowledge_space_unavailable');
  }
}

/** Enumerate every entry in an already-open directory, bounded by `remainingEntries`. */
export async function readAllDirectoryEntries(
  directory: KnowledgeFilesystemDirectory,
  remainingEntries: number,
  signal: AbortSignal | undefined,
): Promise<Array<KnowledgeFilesystemDirent>> {
  const entries: Array<KnowledgeFilesystemDirent> = [];

  while (true) {
    throwIfAborted(signal);
    const entry = await observe(directory.read(), signal);

    if (entry === null) break;
    entries.push(entry);

    if (entries.length > remainingEntries) {
      throw new KnowledgeFilesystemError('knowledge_limit_exceeded');
    }
  }

  return entries;
}

/**
 * Enumerate at most `limit` entries of an already-open directory. Unlike the
 * search walk's bound, a content walk stops at the count instead of failing:
 * the walk itself counts the extra entry and reports its own bound.
 */
export async function readDirectoryEntriesUpTo(
  directory: KnowledgeFilesystemDirectory,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<Array<KnowledgeFilesystemDirent>> {
  const entries: Array<KnowledgeFilesystemDirent> = [];

  while (entries.length < limit) {
    throwIfAborted(signal);
    const entry = await observe(directory.read(), signal);

    if (entry === null) break;
    entries.push(entry);
  }

  return entries;
}

/**
 * Shared `readDirectory` cleanup: close the opened directory (best-effort —
 * a close error only replaces an absent enumeration failure) and translate
 * whatever failure remains. Unlike the file variant, an unexpected ENOENT
 * here means the directory vanished mid-read, not a normal not-found.
 */
export async function closeDirectoryAndTranslateFailure(
  directory: KnowledgeFilesystemDirectory | undefined,
  error: unknown,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (directory !== undefined) {
    try {
      await closeResource(directory, signal);
    } catch (closeError) {
      error ??= closeError;
    }
  }

  if (error instanceof KnowledgeFilesystemError) {
    throw error;
  }

  if (isErrno(error, 'ENOENT')) {
    throw new KnowledgeFilesystemError('knowledge_space_unavailable');
  }

  if (error !== undefined) {
    throw new KnowledgeFilesystemError('knowledge_space_unavailable');
  }
}
