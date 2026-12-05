import path from 'node:path';

import {
  KNOWLEDGE_MAX_ENTRIES,
  KNOWLEDGE_MAX_FILES,
  KNOWLEDGE_MAX_SEARCH_BYTES,
  KNOWLEDGE_MAX_SEARCH_FILE_BYTES,
} from './filesystem/knowledge-filesystem-limits';
import {
  KnowledgeFilesystemError,
  type KnowledgeFilesystemErrorCode,
} from './filesystem/knowledge-filesystem-errors';
import {
  isErrno,
  observe,
  observeResource,
  throwIfAborted,
} from './filesystem/knowledge-filesystem-io';
import {
  compareNames,
  compareSearchMatches,
  collectKnowledgePassages,
  decodeUtf8,
} from './filesystem/knowledge-filesystem-search';
import {
  closeDirectoryAndTranslateFailure,
  closeFileAndTranslateFailure,
  openWalkFile,
  readAllDirectoryEntries,
  readDirectoryEntriesUpTo,
  readWholeFileBytes,
} from './filesystem/knowledge-filesystem-read';
import {
  isMarkdownPath,
  joinRelativePath,
  validatePath,
  validateSearchInput,
} from './knowledge-filesystem-validation';
import { resolveKnowledgeBindingDirectory } from './filesystem/knowledge-filesystem-binding';
import {
  resolveKnowledgeHostPath,
  type KnowledgeHostPathOptions,
} from './filesystem/knowledge-filesystem-host-path';
import { NODE_FILESYSTEM } from './filesystem/knowledge-filesystem-node-port';

export * from './filesystem/knowledge-filesystem-limits';

export {
  KnowledgeFilesystemError,
  type KnowledgeFilesystemErrorCode,
} from './filesystem/knowledge-filesystem-errors';

export { collectKnowledgePassages } from './filesystem/knowledge-filesystem-search';

export type KnowledgeFilesystemBinding = {
  readonly id: string;
  /** Present on database-backed bindings; legacy test/adaptor callers may omit it. */
  readonly name?: string;
  readonly root: string;
  readonly directory: string;
};

/** Mutable operation-wide accounting shared by every targeted space. */
export type KnowledgeFilesystemSearchBudget = {
  remainingEntries: number;
  remainingFiles: number;
  remainingBytes: number;
};

export function createKnowledgeFilesystemSearchBudget(): KnowledgeFilesystemSearchBudget {
  return {
    remainingEntries: KNOWLEDGE_MAX_ENTRIES,
    remainingFiles: KNOWLEDGE_MAX_FILES,
    remainingBytes: KNOWLEDGE_MAX_SEARCH_BYTES,
  };
}

/** A searched file's size, whether declared or actually read, must stay
 * within both the fixed per-file cap and the operation's remaining budget. */
function assertWithinSearchByteBudget(
  size: number,
  budget: KnowledgeFilesystemSearchBudget,
): void {
  if (size > KNOWLEDGE_MAX_SEARCH_FILE_BYTES || size > budget.remainingBytes) {
    throw new KnowledgeFilesystemError('knowledge_limit_exceeded');
  }
}

export type KnowledgeFilesystemStats = {
  readonly size: number;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
};

export type KnowledgeFilesystemDirent = {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
};

export type KnowledgeFilesystemDirectory = {
  read(): Promise<KnowledgeFilesystemDirent | null>;
  close(): Promise<void>;
};

export type KnowledgeFilesystemFile = {
  stat(): Promise<KnowledgeFilesystemStats>;
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
};

export type KnowledgeFilesystemPort = {
  lstat(filePath: string): Promise<KnowledgeFilesystemStats>;
  opendir(directoryPath: string): Promise<KnowledgeFilesystemDirectory>;
  open(filePath: string): Promise<KnowledgeFilesystemFile>;
  realpath(filePath: string): Promise<string>;
  /** Creates one directory, never a chain: a recursive create resolves through
   *  a symbolic link, which is exactly what the walk above refuses. */
  mkdir(directoryPath: string): Promise<void>;
};

export type KnowledgeFilesystemSearchMatch = {
  readonly path: string;
  readonly offset: number;
  readonly limit: number;
  readonly excerpt: string;
};

/** One listed entry of a content walk; a link is reported, never followed. */
export type KnowledgeWalkEntry = {
  readonly name: string;
  readonly kind: 'file' | 'directory' | 'link' | 'other';
};

/** Why a walk read handed back no bytes; the walk counts the skip. */
export type KnowledgeWalkReadRefusal = {
  readonly kind: 'unreadable';
};

/** One opened walk file: its announced size, its bytes, and its close. */
export type KnowledgeWalkStream = {
  readonly size: number;
  readonly chunks: AsyncIterable<Uint8Array | KnowledgeWalkReadRefusal>;
  /** Release the file, for a stream the walk refuses on its announced size. */
  close(): Promise<void>;
};

/** What opening one walk file gives: its stream, or the refusal to count. */
export type KnowledgeWalkOpen = KnowledgeWalkStream | KnowledgeWalkReadRefusal;

export type KnowledgeFilesystemAdapterPort = Pick<
  KnowledgeFilesystemAdapter,
  'search' | 'resolveHostPath' | 'isInsideSpace'
>;

/** The walk half of one bound Space: listing, classification, bounded reads. */
export type KnowledgeWalkAdapter = Pick<
  KnowledgeFilesystemAdapter,
  'inspectWalk' | 'listWalk' | 'openWalk'
>;

/**
 * The walk surface for one binding the trusted resolver already returned.
 * Separate from {@link KnowledgeFilesystemAdapterPort} because a reader needs
 * one file at a time, while a walk needs a whole tree; a tool that only reads
 * never depends on it.
 */
export function createKnowledgeWalkAdapter(
  binding: KnowledgeFilesystemBinding,
): KnowledgeWalkAdapter {
  return new KnowledgeFilesystemAdapter(binding);
}

export type KnowledgeFilesystemSearchOptions = {
  readonly signal?: AbortSignal;
  readonly budget?: KnowledgeFilesystemSearchBudget;
  readonly after?: KnowledgeFilesystemSearchAfter;
  readonly maxResults?: number;
};

export type KnowledgeFilesystemSearchAfter = {
  readonly path: string;
  readonly offset: number;
};

export type KnowledgeFilesystemPassageOptions = {
  readonly signal?: AbortSignal;
  readonly after?: KnowledgeFilesystemSearchAfter;
  readonly maxResults?: number;
};

type DirectoryReadResult = {
  readonly entries: Array<KnowledgeFilesystemDirent>;
  readonly count: number;
};

/** State threaded through one `search()` directory walk: the mutable spend
 * budget and result accumulator, plus the query and options every entry is
 * checked against. */
type KnowledgeSearchWalkContext = {
  readonly query: string;
  readonly budget: KnowledgeFilesystemSearchBudget;
  readonly matches: Array<KnowledgeFilesystemSearchMatch>;
  readonly maxResults: number;
  readonly after: KnowledgeFilesystemSearchAfter | undefined;
  readonly signal: AbortSignal | undefined;
};

/** What one directory entry contributes to the walk: a subdirectory to
 * enqueue, or nothing further (rejected, skipped, or already searched). */
type KnowledgeSearchEntryOutcome =
  | { kind: 'descend'; item: { absolutePath: string; relativePath: string } }
  | { kind: 'none' };

/** Used by `readFile`: the already-open file must be a regular, non-symlink
 *  file within its own caller's byte budget. */
function assertReadableFileStats(
  fileStats: KnowledgeFilesystemStats,
  maxBytes: number,
): void {
  if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
    throw new KnowledgeFilesystemError('knowledge_path_invalid');
  }

  if (fileStats.size > maxBytes) {
    throw new KnowledgeFilesystemError('knowledge_limit_exceeded');
  }
}

/** A listed entry as a walk sees it: a link stays a link, and a name the Space
 *  rules cannot address is neither a file nor a directory. */
function walkEntry(entry: KnowledgeFilesystemDirent): KnowledgeWalkEntry {
  if (entry.isSymbolicLink()) return { name: entry.name, kind: 'link' };

  if (!entry.isDirectory() && !entry.isFile())
    return { name: entry.name, kind: 'other' };

  try {
    validatePath(entry.name);
  } catch {
    return { name: entry.name, kind: 'other' };
  }

  return { name: entry.name, kind: entry.isDirectory() ? 'directory' : 'file' };
}

/**
 * Bounded, live filesystem access for one trusted Knowledge Space binding.
 * This class deliberately knows nothing about owners, PostgreSQL, Git, or
 * caller-selected roots. Its binding is the output of the trusted resolver.
 */
export class KnowledgeFilesystemAdapter {
  constructor(
    private readonly binding: KnowledgeFilesystemBinding,
    private readonly fileSystem: KnowledgeFilesystemPort = NODE_FILESYSTEM,
  ) {}

  async search(
    query: string,
    limit: number,
    options: KnowledgeFilesystemSearchOptions = {},
  ): Promise<Array<KnowledgeFilesystemSearchMatch>> {
    validateSearchInput(query, limit);
    const directory = await this.resolveBindingDirectory(options.signal);

    const ctx: KnowledgeSearchWalkContext = {
      query,
      budget: options.budget ?? createKnowledgeFilesystemSearchBudget(),
      matches: [],
      maxResults: options.maxResults ?? limit,
      after: options.after,
      signal: options.signal,
    };

    const pending = [{ absolutePath: directory, relativePath: '' }];

    while (pending.length > 0) {
      throwIfAborted(ctx.signal);
      const current = pending.pop()!;

      const directoryResult = await this.readSearchDirectory(
        current.absolutePath,
        ctx,
      );

      ctx.budget.remainingEntries -= directoryResult.count;
      const entries = directoryResult.entries;
      entries.sort((left, right) => compareNames(left.name, right.name));

      for (const entry of entries) {
        throwIfAborted(ctx.signal);

        const outcome = await this.processSearchEntry(
          entry,
          current,
          directory,
          ctx,
        );

        if (outcome.kind === 'descend') pending.push(outcome.item);
      }
    }

    return ctx.matches.sort(compareSearchMatches);
  }

  /**
   * Resolve one directory entry during a search walk: a symlink is rejected,
   * a subdirectory is handed back to enqueue, and a markdown file is
   * searched in place (its matches folded into `ctx.matches`).
   */
  private async processSearchEntry(
    entry: KnowledgeFilesystemDirent,
    current: { absolutePath: string; relativePath: string },
    directory: string,
    ctx: KnowledgeSearchWalkContext,
  ): Promise<KnowledgeSearchEntryOutcome> {
    const relativePath = joinRelativePath(current.relativePath, entry.name);
    const components = validatePath(relativePath);
    const absolutePath = path.join(directory, ...components);

    const stats = await this.lstat(
      absolutePath,
      'knowledge_space_unavailable',
      ctx.signal,
    );

    if (stats.isSymbolicLink() || entry.isSymbolicLink()) {
      throw new KnowledgeFilesystemError('knowledge_path_invalid');
    }

    if (stats.isDirectory()) {
      return { kind: 'descend', item: { absolutePath, relativePath } };
    }

    if (stats.isFile() && isMarkdownPath(relativePath)) {
      await this.searchMarkdownFile(absolutePath, relativePath, stats, ctx);
    }

    return { kind: 'none' };
  }

  /** Read, budget-check, and search one already-identified markdown file,
   * folding its passages into `ctx.matches` bounded to `ctx.maxResults`. */
  private async searchMarkdownFile(
    absolutePath: string,
    relativePath: string,
    stats: KnowledgeFilesystemStats,
    ctx: KnowledgeSearchWalkContext,
  ): Promise<void> {
    const { budget, query, maxResults, after, signal } = ctx;

    if (budget.remainingFiles <= 0) {
      throw new KnowledgeFilesystemError('knowledge_limit_exceeded');
    }

    budget.remainingFiles -= 1;
    assertWithinSearchByteBudget(stats.size, budget);

    const bytes = await this.readFile(
      absolutePath,
      Math.min(KNOWLEDGE_MAX_SEARCH_FILE_BYTES, budget.remainingBytes),
      signal,
    );

    assertWithinSearchByteBudget(bytes.length, budget);
    budget.remainingBytes -= bytes.length;

    const fileMatches = await collectKnowledgePassages(
      relativePath,
      decodeUtf8(bytes),
      query,
      { signal, after, maxResults },
    );

    for (const match of fileMatches) {
      ctx.matches.push(match);
      ctx.matches.sort(compareSearchMatches);

      if (ctx.matches.length > maxResults) ctx.matches.pop();
    }
  }

  /**
   * Resolve the deepest existing ancestor of `hostPath` through every symbolic
   * link and report whether it is still inside this Space. The walk refuses a
   * link at each component, but only at the moment it looks; this is the check
   * that runs immediately before an operation, so a component swapped in
   * afterwards is caught before the bytes move rather than after.
   */
  async isInsideSpace(
    hostPath: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const directory = await this.resolveBindingDirectory(signal);
    let candidate = hostPath;

    while (candidate.length > directory.length) {
      try {
        const real = await this.realpath(candidate, signal);

        return real === directory || real.startsWith(directory + path.sep);
      } catch {
        const parent = path.dirname(candidate);

        if (parent === candidate) return false;
        candidate = parent;
      }
    }

    return candidate === directory;
  }

  /**
   * Resolve a Knowledge-relative path to its host path for a caller that
   * opens the target itself. Every component is `lstat`ed and a symbolic link
   * anywhere on the way is refused without being followed; `undefined`
   * addresses the Space's own directory. The final component may be a file or
   * a directory, so this is not a read: the caller decides what to do with
   * what it finds, and closes the check-to-open window with `O_NOFOLLOW`.
   */
  async resolveHostPath(
    relativePath: string | undefined,
    options: KnowledgeHostPathOptions = {},
  ): Promise<string> {
    const directory = await this.resolveBindingDirectory(options.signal);

    return resolveKnowledgeHostPath(
      directory,
      relativePath,
      {
        lstat: (filePath) =>
          this.lstat(filePath, 'knowledge_not_found', options.signal),
        mkdir: (directoryPath) => this.mkdir(directoryPath),
      },
      options,
    );
  }

  /**
   * Classify one path a content walk is about to enter. Components settle
   * through the same `lstat` walk `read` uses, so a symbolic link anywhere on
   * the way is refused and the target stays inside the resolved Space.
   */
  async inspectWalk(
    relativePath: string,
    signal?: AbortSignal,
  ): Promise<'file' | 'directory'> {
    const hostPath = await this.walkHostPath(relativePath, signal);
    const stats = await this.lstat(hostPath, 'knowledge_not_found', signal);

    if (stats.isSymbolicLink()) {
      throw new KnowledgeFilesystemError('knowledge_path_invalid');
    }

    return stats.isDirectory() ? 'directory' : 'file';
  }

  /**
   * List one directory of a content walk. A name the Space rules cannot
   * address is reported as `other`, so the walk lists it without opening it.
   * The listing stops one entry past the bound instead of failing: the walk
   * counts that entry and reports its own `entry_bound`, so one very large
   * directory yields a partial page rather than a refused call.
   */
  async listWalk(
    relativePath: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<KnowledgeWalkEntry>> {
    const hostPath = await this.walkHostPath(relativePath, signal);

    const result = await this.readDirectory(
      hostPath,
      (directory) =>
        readDirectoryEntriesUpTo(directory, KNOWLEDGE_MAX_ENTRIES + 1, signal),
      signal,
    );

    return result.entries.map(walkEntry);
  }

  /**
   * Open one file of a content walk and stream its bytes, so a file of any
   * size is searched without being held whole. The caller applies its own
   * bounds. A file the walk cannot open, or one that is not a regular file
   * after its `fstat`, is a skip the caller counts; a file that vanished
   * between the listing and this read is one of those skips, not a result
   * that ends the call.
   */
  async openWalk(
    relativePath: string,
    signal?: AbortSignal,
  ): Promise<KnowledgeWalkOpen> {
    try {
      const hostPath = await this.walkHostPath(relativePath, signal);

      const file = await observeResource(
        () => this.fileSystem.open(hostPath),
        signal,
      );

      return await openWalkFile(file, signal);
    } catch (error) {
      if (
        error instanceof KnowledgeFilesystemError &&
        error.code === 'knowledge_cancelled'
      ) {
        throw error;
      }

      return { kind: 'unreadable' };
    }
  }

  private walkHostPath(
    relativePath: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    return this.resolveHostPath(
      relativePath.length === 0 ? undefined : relativePath,
      { signal },
    );
  }

  private resolveBindingDirectory(
    signal: AbortSignal | undefined,
  ): Promise<string> {
    return resolveKnowledgeBindingDirectory(this.binding, {
      lstat: (filePath) =>
        this.lstat(filePath, 'knowledge_space_unavailable', signal),
      realpath: (filePath) => this.realpath(filePath, signal),
    });
  }

  /**
   * One directory of a search walk: the entries it may still list, under the
   * search's own entry budget, which is a failure when it runs out.
   */
  private readSearchDirectory(
    directoryPath: string,
    ctx: KnowledgeSearchWalkContext,
  ): Promise<DirectoryReadResult> {
    return this.readDirectory(
      directoryPath,
      (directory) =>
        readAllDirectoryEntries(
          directory,
          ctx.budget.remainingEntries,
          ctx.signal,
        ),
      ctx.signal,
    );
  }

  private async readDirectory(
    directoryPath: string,
    readEntries: (
      directory: KnowledgeFilesystemDirectory,
    ) => Promise<Array<KnowledgeFilesystemDirent>>,
    signal: AbortSignal | undefined,
  ): Promise<DirectoryReadResult> {
    const stats = await this.lstat(
      directoryPath,
      'knowledge_space_unavailable',
      signal,
    );

    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new KnowledgeFilesystemError('knowledge_path_invalid');
    }

    let directory: KnowledgeFilesystemDirectory | undefined;
    let failure: unknown;
    let entries: Array<KnowledgeFilesystemDirent> | undefined;

    try {
      directory = await observeResource(
        () => this.fileSystem.opendir(directoryPath),
        signal,
      );
      entries = await readEntries(directory);
    } catch (error) {
      failure = error;
    }

    await closeDirectoryAndTranslateFailure(directory, failure, signal);

    return { entries: entries ?? [], count: entries?.length ?? 0 };
  }

  private async lstat(
    filePath: string,
    missingCode: KnowledgeFilesystemErrorCode,
    signal: AbortSignal | undefined,
  ): Promise<KnowledgeFilesystemStats> {
    try {
      return await observe(this.fileSystem.lstat(filePath), signal);
    } catch (error) {
      if (error instanceof KnowledgeFilesystemError) throw error;

      if (isErrno(error, 'ENOENT')) {
        throw new KnowledgeFilesystemError(missingCode);
      }

      throw new KnowledgeFilesystemError('knowledge_space_unavailable');
    }
  }

  private async readFile(
    filePath: string,
    maxBytes: number,
    signal: AbortSignal | undefined,
  ): Promise<Buffer> {
    let file: KnowledgeFilesystemFile | undefined;
    let failure: unknown;
    let bytes: Buffer | undefined;

    try {
      file = await observeResource(
        () => this.fileSystem.open(filePath),
        signal,
      );
      const fileStats = await observe(file.stat(), signal);
      assertReadableFileStats(fileStats, maxBytes);
      bytes = await readWholeFileBytes(file, maxBytes, signal);
    } catch (error) {
      failure = error;
    }

    await closeFileAndTranslateFailure(file, failure, signal);

    return bytes ?? Buffer.alloc(0);
  }

  /**
   * A single-level create. `EEXIST` means something else got there first —
   * another worker creating the same directory, or a symbolic link planted in
   * the race this walk exists to lose safely. Either way the caller's next
   * `lstat` is what decides, so the collision is not an error here.
   */
  private async mkdir(directoryPath: string): Promise<void> {
    try {
      await this.fileSystem.mkdir(directoryPath);
    } catch (error) {
      if (error instanceof KnowledgeFilesystemError) throw error;

      if (isErrno(error, 'EEXIST')) return;
      throw new KnowledgeFilesystemError('knowledge_space_unavailable');
    }
  }

  private async realpath(
    filePath: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    try {
      return await observe(this.fileSystem.realpath(filePath), signal);
    } catch (error) {
      if (error instanceof KnowledgeFilesystemError) throw error;
      throw new KnowledgeFilesystemError('knowledge_space_unavailable');
    }
  }
}
