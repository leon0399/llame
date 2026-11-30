import { create } from '@bufbuild/protobuf';
import {
  fsGrepCursorKey,
  SearchFilesRequestSchema,
  SearchStop,
  SkipReason,
  FileFailureReason,
  type FsGrepParams,
  type FsGrepPassage,
  type FsGrepResult,
  type FsGrepWarningKind,
  type SearchFilesResponse,
} from '@workspace/machine-protocol';
import { GREP_LIMITS, grepPassageUnits } from '@workspace/native-file-tools';
import type { GrepPassage } from '@workspace/native-file-tools';
import type { SearchEnd } from '@workspace/machine-protocol';
import type {
  MachineSession,
  MachineRequestOptions,
} from '../machine-session.js';
import type { Handler } from './index.js';
import {
  cursorDecode,
  cursorEncode,
  type HubCursor,
  type SearchPositionValue,
} from './search-cursor.js';
import { makeSearchResult } from './search-result.js';

type BufferedMatch = {
  path: string;
  line: number;
  lines: Array<{ number: number; text: string }>;
};

type PassageGroup = {
  path: string;
  startLine: number;
  endLine: number;
  lines: Map<number, string>;
  matches: Array<number>;
};

function warningKind(reason: SkipReason): FsGrepWarningKind | undefined {
  switch (reason) {
    case SkipReason.BINARY:
      return 'binary';
    case SkipReason.NOT_UTF8:
      return 'invalid_utf8';
    case SkipReason.TOO_LARGE:
      return 'oversized';
    case SkipReason.UNREADABLE:
      return 'unreadable';
    case SkipReason.SYMLINK:
      return 'link';
    case SkipReason.IGNORED:
    case SkipReason.UNSPECIFIED:
      return undefined;
    default:
      return undefined;
  }
}

function searchFailureType(
  reason: FileFailureReason,
): Extract<FsGrepResult, { status: 'error' }>['type'] {
  switch (reason) {
    case FileFailureReason.NOT_FOUND:
      return 'not_found';
    case FileFailureReason.WRONG_KIND:
      return 'not_regular_file';
    case FileFailureReason.NOT_UTF8:
      return 'invalid_utf8';
    case FileFailureReason.ALREADY_EXISTS:
      return 'file_exists';
    case FileFailureReason.TEXT_NOT_FOUND:
      return 'old_text_not_found';
    case FileFailureReason.TEXT_AMBIGUOUS:
      return 'old_text_ambiguous';
    case FileFailureReason.OUTCOME_UNKNOWN:
      return 'outcome_unknown';
    case FileFailureReason.DIRECTORY_TOO_LARGE:
      return 'directory_too_large';
    case FileFailureReason.FILE_TOO_LARGE:
      return 'representation_too_large';
    case FileFailureReason.IO:
      return 'executor_unavailable';
    case FileFailureReason.UNSPECIFIED:
      return 'invalid_path';
    default:
      return 'invalid_path';
  }
}

function groupsFrom(
  matches: ReadonlyArray<BufferedMatch>,
): Array<PassageGroup> {
  const groups: Array<PassageGroup> = [];
  let current: PassageGroup | undefined;

  for (const match of matches) {
    const first = match.lines[0]?.number ?? match.line;
    const last = match.lines.at(-1)?.number ?? match.line;

    if (
      current === undefined ||
      current.path !== match.path ||
      first > current.endLine + 1
    ) {
      current = {
        path: match.path,
        startLine: first,
        endLine: last,
        lines: new Map(),
        matches: [],
      };
      groups.push(current);
    }

    current.startLine = Math.min(current.startLine, first);
    current.endLine = Math.max(current.endLine, last);

    for (const line of match.lines) current.lines.set(line.number, line.text);
    current.matches.push(match.line);
  }

  return groups;
}

function numbered(
  group: PassageGroup,
  from = group.startLine,
  to = group.endLine,
): string {
  const lines: Array<string> = [];

  for (let line = from; line <= to; line += 1) {
    const text = group.lines.get(line);

    if (text !== undefined) lines.push(`${line}: ${text}`);
  }

  return lines.join('\n');
}

function asNativePassage(group: PassageGroup): GrepPassage {
  return {
    locator: `${group.path}:L${group.startLine}-${group.endLine}`,
    content: numbered(group),
    matches: group.matches,
  };
}

function toResultPassage(passage: GrepPassage, capped: boolean): FsGrepPassage {
  const separator = passage.locator.lastIndexOf(':L');
  const path = passage.locator.slice(0, separator);
  const range = passage.locator.slice(separator + 2).split('-');
  const startLine = Number(range[0]);
  const endLine = Number(range[1]);

  return {
    path,
    startLine,
    endLine,
    content: passage.content,
    matches: passage.matches,
    ...(capped && { capped: true as const }),
    ...(passage.cut && { cut: true as const }),
  };
}

function encodeSearchRequest(
  params: FsGrepParams,
  after?: SearchPositionValue,
) {
  return create(SearchFilesRequestSchema, {
    path: params.path,
    glob: params.globSuffix ?? '',
    patterns: [...params.patterns],
    literal: params.literal,
    ignoreCase: params.ignoreCase,
    contextLines: GREP_LIMITS.contextLines,
    respectIgnoreFiles: true,
    ...(after && { after }),
    bounds: {
      // A page can fill a passage with one hit per line. Keep this bound
      // independent of the number of files the page may display.
      matches: GREP_LIMITS.passageLines,
      files: Math.min(
        params.bounds.files ?? params.bounds.limit,
        params.bounds.limit,
      ),
      ...(params.bounds.bytes !== null && {
        bytes: BigInt(params.bounds.bytes),
      }),
      ...(params.bounds.fileBytes !== null && {
        fileBytes: BigInt(params.bounds.fileBytes),
      }),
    },
  });
}

function continuationUnits(cursor: HubCursor): number {
  return (
    `[more results. Continue with cursor: ${cursorEncode(cursor)}]`.length + 1
  );
}

type PageGroupsOptions = {
  readonly groups: Array<PassageGroup>;
  readonly cappedGroups: ReadonlySet<PassageGroup>;
  readonly params: FsGrepParams;
  readonly inputHash: string;
  readonly daemonHasMore: boolean;
};

type PageGroupsResult = { results: Array<FsGrepPassage>; cursor?: string };

function cutGroup(group: PassageGroup, inputHash: string, pageUnits: number) {
  const passage = asNativePassage(group);
  const lines = passage.content.split('\n');
  let fitting = 0;

  for (let lineCount = 1; lineCount <= lines.length; lineCount += 1) {
    const end = group.startLine + lineCount - 1;

    const candidate: GrepPassage = {
      ...passage,
      locator: `${group.path}:L${group.startLine}-${end}`,
      content: lines.slice(0, lineCount).join('\n'),
      matches: group.matches.filter((line) => line <= end),
      cut: true,
    };

    const cursor = { after: { path: group.path, line: end }, inputHash };

    if (
      grepPassageUnits(undefined, candidate) + continuationUnits(cursor) >
      pageUnits
    )
      break;
    fitting = lineCount;
  }

  fitting = Math.max(1, fitting);
  const end = Math.min(group.endLine, group.startLine + fitting - 1);

  return {
    passage: {
      ...passage,
      locator: `${group.path}:L${group.startLine}-${end}`,
      content: lines.slice(0, fitting).join('\n'),
      matches: group.matches.filter((line) => line <= end),
      cut: true as const,
    },
    cursor: cursorEncode({ after: { path: group.path, line: end }, inputHash }),
  };
}

function afterGroup(group: PassageGroup, inputHash: string): HubCursor {
  return { after: { path: group.path, line: group.endLine }, inputHash };
}

function pageGroups(options: PageGroupsOptions): PageGroupsResult {
  const { groups, cappedGroups, params, inputHash, daemonHasMore } = options;
  const results: Array<FsGrepPassage> = [];
  let previous: GrepPassage | undefined;
  let last: PassageGroup | undefined;
  let units = 0;
  let files = 0;

  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index];

    if (group === undefined) continue;

    const passage = asNativePassage(group);

    const hasMore = index + 1 < groups.length || daemonHasMore;
    const startsFile = last?.path !== group.path;
    const added = grepPassageUnits(previous, passage);

    const reserve = hasMore
      ? continuationUnits(afterGroup(group, inputHash))
      : 0;

    if (
      units + added + reserve > params.bounds.pageUnits ||
      (startsFile && files >= params.bounds.limit && last !== undefined)
    ) {
      if (last !== undefined) {
        return {
          results,
          cursor: cursorEncode(afterGroup(last, inputHash)),
        };
      }

      const cut = cutGroup(group, inputHash, params.bounds.pageUnits);
      results.push(toResultPassage(cut.passage, cappedGroups.has(group)));

      return { results, cursor: cut.cursor };
    }

    if (startsFile) files += 1;
    units += added;
    last = group;
    previous = passage;
    results.push(toResultPassage(passage, cappedGroups.has(group)));
  }

  return { results };
}

type SearchFailure = Extract<FsGrepResult, { status: 'error' }>;

type SearchCollection = {
  readonly matches: Array<BufferedMatch>;
  readonly warningCounts: Map<FsGrepWarningKind, number>;
  readonly ignoredPaths: Array<string>;
  readonly ignoredAtLeast: boolean;
  readonly end?: SearchEnd;
};

type SearchCollectionState = {
  matches: Array<BufferedMatch>;
  warningCounts: Map<FsGrepWarningKind, number>;
  ignoredPaths: Array<string>;
  ignoredAtLeast: boolean;
  end?: SearchEnd;
};

function bufferedLine(text: string): string {
  if (text.length <= GREP_LIMITS.lineCodeUnits) return text;

  // Copy the visible prefix so the retained text cannot keep the full line alive.
  const prefix = Buffer.from(
    text.slice(0, GREP_LIMITS.lineCodeUnits),
    'utf16le',
  ).toString('utf16le');

  return `${prefix}…`;
}

function bufferMatch({ path, line, lines }: BufferedMatch): BufferedMatch {
  return {
    path,
    line,
    lines: lines.map(({ number, text }) => ({
      number,
      text: bufferedLine(text),
    })),
  };
}

function consumeResponse(
  state: SearchCollectionState,
  response: SearchFilesResponse,
): SearchFailure | undefined {
  switch (response.event.case) {
    case 'match':
      state.matches.push(bufferMatch(response.event.value));

      return undefined;

    case 'skipped': {
      const { path, reason } = response.event.value;
      const kind = warningKind(reason);

      if (kind !== undefined) {
        state.warningCounts.set(kind, (state.warningCounts.get(kind) ?? 0) + 1);
      } else if (reason === SkipReason.IGNORED) {
        if (state.ignoredPaths.length < GREP_LIMITS.ignoredReported)
          state.ignoredPaths.push(path);
        else state.ignoredAtLeast = true;
      }

      return undefined;
    }

    case 'end':
      state.end = response.event.value;

      return undefined;
    case 'failure':
      return {
        status: 'error',
        type: searchFailureType(response.event.value.reason),
        message: response.event.value.message,
      };
    case undefined:
      return undefined;
  }
}

async function collectSearch(
  session: MachineSession,
  params: FsGrepParams,
  after: SearchPositionValue | undefined,
  options?: MachineRequestOptions,
): Promise<SearchCollection | SearchFailure> {
  const stream = session.clients.files.searchFiles(
    encodeSearchRequest(params, after),
    session.callOptions({
      ...options,
      envelope: options?.envelope ?? params.envelope,
    }),
  );

  const state: SearchCollectionState = {
    matches: [],
    warningCounts: new Map(),
    ignoredPaths: [],
    ignoredAtLeast: false,
  };

  try {
    for await (const response of stream) {
      const failure = consumeResponse(state, response);

      if (failure !== undefined) return failure;
    }
  } catch (error) {
    throw session.mapRefusal(error);
  }

  return state;
}

function limitPassages(groups: Array<PassageGroup>) {
  const countsByFile = new Map<string, number>();

  for (const group of groups) {
    countsByFile.set(group.path, (countsByFile.get(group.path) ?? 0) + 1);
  }

  const limitedGroups: Array<PassageGroup> = [];
  const cappedGroups = new Set<PassageGroup>();
  const emittedByFile = new Map<string, number>();

  for (const group of groups) {
    const emitted = emittedByFile.get(group.path) ?? 0;

    if (emitted === 20) continue;

    emittedByFile.set(group.path, emitted + 1);
    limitedGroups.push(group);

    if (emitted === 19 && (countsByFile.get(group.path) ?? 0) > 20) {
      cappedGroups.add(group);
    }
  }

  return { groups: limitedGroups, cappedGroups };
}

export const searchHandlers: Partial<Record<'fs.grep', Handler<'fs.grep'>>> = {
  'fs.grep': async (
    session: MachineSession,
    params: FsGrepParams,
    options?: MachineRequestOptions,
  ): Promise<FsGrepResult> => {
    const inputHash = fsGrepCursorKey(params);

    const after =
      params.cursor === undefined
        ? undefined
        : cursorDecode(params.cursor, inputHash);

    if (params.cursor !== undefined && after === undefined) {
      return {
        status: 'error',
        type: 'invalid_input',
        message:
          'The grep cursor is invalid or belongs to different search inputs.',
      };
    }

    const collection = await collectSearch(session, params, after, options);

    if ('status' in collection) return collection;

    const limited = limitPassages(groupsFrom(collection.matches));

    const page = pageGroups({
      groups: limited.groups,
      cappedGroups: limited.cappedGroups,
      params,
      inputHash,
      daemonHasMore:
        collection.end?.stop !== SearchStop.COMPLETE &&
        collection.end?.position !== undefined,
    });

    return makeSearchResult({
      params,
      page,
      inputHash,
      end: collection.end,
      warningCounts: collection.warningCounts,
      ignoredPaths: collection.ignoredPaths,
      ignoredAtLeast: collection.ignoredAtLeast,
    });
  },
};
