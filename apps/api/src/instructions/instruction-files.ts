/**
 * Candidate resolution and bounded reading for per-directory instruction files
 * (openspec/changes/instruction-files, design D3/D4/D6/D8).
 *
 * Every world a trigger can name is addressed by an `InstructionScope`: keys
 * are absolute Machine paths for a Machine and Space-relative paths for a
 * Knowledge Space, and the scope decides what an entry is labelled and keyed
 * by. The probe and the page reader are injected: existence is probed without
 * a permission decision, and each existing candidate is then read through the
 * native `read` tool, so the `read` permission group stays the only authority
 * over what may enter the model's context.
 */

import { readdir } from 'node:fs/promises';

import {
  formatLineRange,
  type HostPathStat,
  MAX_READ_LINES,
} from '@workspace/native-file-tools';
import { isNumber, isString } from '@workspace/runtime-safety';

import { type ToolResult } from '../tools/types';

/** First existing regular file per directory wins; an earlier name replaces later ones. */
export const BASE_CHAIN = [
  'LLAME.override.md',
  'LLAME.md',
  'AGENTS.override.md',
  'AGENTS.md',
  'CLAUDE.override.md',
  'CLAUDE.md',
] as const;

/** Selected independently of the base chain, base file first in a bundle. */
export const LOCAL_CHAIN = [
  'LLAME.local.md',
  'AGENTS.local.md',
  'CLAUDE.local.md',
] as const;

/** One model-visible file body is cut at this many UTF-8 bytes. */
export const INSTRUCTION_FILE_BYTE_LIMIT = 32 * 1024;

/**
 * How one trigger's world is addressed. A key is an absolute Machine path for
 * a Machine and a Space-relative path for a Knowledge Space, where the empty
 * key is the Space's own directory. The scope supplies the label an entry is
 * named by, the canonical identity it is keyed by, and the listing the chain
 * is selected from, so every world shares one selection and read contract.
 */
export interface InstructionScope {
  /** The broadest directory this world walks: a registered root, or a Space's own directory. */
  readonly root: string;
  /** Machine directory admission can select another root, or no chain. */
  readonly chainRoot?: (key: string) => string | undefined;
  /** The logical label of one key: a `machine://` locator or a `kb://` locator. */
  readonly label: (key: string) => string;
  /**
   * One key, resolved. `canonicalPath` is the identity a seen set and a
   * self-read exclusion compare: the Machine-resolved realpath as a locator,
   * or the logical locator for a Knowledge Space, which resolves no links.
   */
  readonly probe: (key: string) => Promise<HostPathStat>;
  /** The exact entry names one directory key holds; empty when it cannot be listed. */
  readonly list: (key: string) => Promise<ReadonlyArray<string>>;
}

/** One entry's key inside `key`; a root directory holds the bare name. */
function joinKey(key: string, name: string): string {
  return key === '' || key === '/' ? `${key}${name}` : `${key}/${name}`;
}

/** The directory holding `key`, or the world's own root for a top-level key. */
export function parentKey(key: string, root: string): string {
  // A cut at or before the first separator, and no cut at all, both mean the
  // key has no directory of its own: the empty prefix is the world root.
  const cut = key.lastIndexOf('/');

  return cut <= 0 ? root : key.slice(0, cut);
}

/**
 * Every directory from `root` down to `key`, inclusive and broadest first. The
 * walk never leaves `root`, so a Space never reaches a host ancestor and a
 * Machine never reaches a directory above its registered root.
 *
 * A key is read in the world's own key space first: a host key is already
 * absolute under `/`, a Space key is already relative, and a Machine key is an
 * absolute Machine path — so the key a Machine trigger resolves to when the
 * trigger is the registered root itself, or when it is a directory under it,
 * walks that root and then the path inside it, instead of being read a second
 * time as a path relative to the root.
 */
export function walkFrom(root: string, key: string): Array<string> {
  const directories = [root];
  let current = '';

  for (const segment of relativeKey(root, key).split('/')) {
    if (segment === '') continue;
    current = current === '' ? segment : `${current}/${segment}`;
    directories.push(joinKey(root, current));
  }

  return directories;
}

/** The admitted directory chain for a trigger or import, broadest first. */
export function chainDirectories(
  scope: InstructionScope,
  key: string,
): Array<string> {
  const root =
    scope.chainRoot === undefined ? scope.root : scope.chainRoot(key);

  return root === undefined ? [] : walkFrom(root, key);
}

/**
 * One key as the path it spells inside `root`'s own key space. A root with no
 * directory of its own — the host filesystem, or a Space's own directory —
 * carries no prefix to cut: a key that opens with a separator loses it here,
 * which names the same directories, because the walk below drops the empty
 * segment it leaves behind.
 */
function relativeKey(root: string, key: string): string {
  if (key === root) return '';
  const prefix = `${root}/`;

  return key.startsWith(prefix) ? key.slice(prefix.length) : key;
}

/**
 * The directory a native read/edit/write path touches, together with the file
 * identity of that one probe. `directory` is a key of the same scope.
 */
export interface TouchedPath {
  /**
   * The key itself when it is an existing directory, else its parent, whether
   * or not that parent exists.
   */
  readonly directory: string;
  /**
   * The canonical identity of the regular file the key names — a host realpath
   * with symlinks followed, or the logical locator in a Space, which resolves
   * no links. Undefined for a directory, a non-regular entry, and a key that
   * does not exist. The producer compares it against candidate canonical paths,
   * so one probe answers both questions.
   */
  readonly canonicalPath: string | undefined;
}

/**
 * Probe one path: the directory it touches, plus its canonical file identity
 * when it names a regular file.
 */
export async function touchedPath(
  scope: InstructionScope,
  key: string,
): Promise<TouchedPath> {
  const probe = await scope.probe(key);

  return {
    directory: probe.kind === 'directory' ? key : parentKey(key, scope.root),
    canonicalPath: probe.kind === 'file' ? probe.canonicalPath : undefined,
  };
}

export interface InstructionCandidate {
  /** The label as selected in the walk; it names the model-visible block. */
  readonly path: string;
  /** The canonical identity; the seen-set key that collapses duplicates. */
  readonly canonicalPath: string;
  /** The probed byte size, the baseline for the omitted-byte count. */
  readonly size: number;
  /** This candidate applies everywhere on its Machine, not one directory. */
  readonly machine?: boolean;
}

/**
 * The exact names one directory holds: nothing is probed for a name the
 * directory does not list under that exact spelling, so a case-insensitive host
 * cannot match `AGENTS.md` to `agents.md`. A directory that cannot be listed
 * (missing, unreadable) yields no candidates.
 */
export async function listDirectoryNames(
  directory: string,
): Promise<ReadonlyArray<string>> {
  try {
    return await readdir(directory);
  } catch {
    return [];
  }
}

/**
 * One base candidate and, independently, one local candidate for `key`, base
 * first. Only names the listing carries are probed, matched exactly in chain
 * order; a non-regular entry continues the chain; an empty regular file is
 * selected and ends it.
 */
export async function selectCandidates(
  scope: InstructionScope,
  key: string,
): Promise<Array<InstructionCandidate>> {
  const listed = await scope.list(key);
  const candidates: Array<InstructionCandidate> = [];

  for (const chain of [BASE_CHAIN, LOCAL_CHAIN]) {
    for (const name of chain) {
      if (!listed.includes(name)) continue;
      const entry = joinKey(key, name);
      const probe = await scope.probe(entry);

      if (probe.kind !== 'file') continue;
      candidates.push({
        path: scope.label(entry),
        canonicalPath: probe.canonicalPath,
        size: probe.size,
      });
      break;
    }
  }

  return candidates;
}

export type ReadPage = (
  selectorPath: string,
  canonicalPath?: string,
) => Promise<ToolResult>;

/**
 * One bounded `:raw` page of `path` starting at line `from`, in the canonical
 * selector spelling every instruction read prints.
 */
export function instructionPage(path: string, from: number): string {
  return `${path}:raw:${formatLineRange(from, from + MAX_READ_LINES - 1)}`;
}

export type InstructionFileRead =
  | {
      readonly kind: 'loaded';
      readonly content: string;
      readonly truncated: boolean;
      readonly omittedBytes: number;
    }
  | { readonly kind: 'denied' }
  | { readonly kind: 'failed' };

/** The longest prefix of `value` whose UTF-8 encoding fits `limit` bytes. */
function cutToByteLimit(value: string, limit: number): string {
  const buffer = new Uint8Array(limit);

  return value.slice(0, new TextEncoder().encodeInto(value, buffer).read);
}

function loaded(
  candidate: InstructionCandidate,
  content: string,
): InstructionFileRead {
  const omittedBytes = Math.max(
    0,
    candidate.size - Buffer.byteLength(content, 'utf8'),
  );

  return { kind: 'loaded', content, truncated: omittedBytes > 0, omittedBytes };
}

/**
 * Read one candidate as consecutive bounded `:raw` pages, cut at
 * INSTRUCTION_FILE_BYTE_LIMIT UTF-8 bytes on a character boundary.
 *
 * Each page starts after the last complete line collected, never at the
 * previous page's `nextOffset`: that offset points past a line the native
 * reader could not render, so starting there would silently join text across
 * the hole. A page that adds no line ends the file there, as does
 * `invalid_selector` on a continuation page; a `permission_denied` page denies
 * the whole file and any other error fails it.
 */
export async function readInstructionFile(
  candidate: InstructionCandidate,
  readPage: ReadPage,
  canonicalPath?: string,
): Promise<InstructionFileRead> {
  let content = '';
  let lines = 0;

  for (;;) {
    const selectorPath = instructionPage(candidate.path, lines + 1);

    const result = await readPage(
      selectorPath,
      lines === 0 ? canonicalPath : undefined,
    );

    if (result.status === 'error') {
      if (result.type === 'permission_denied') return { kind: 'denied' };

      if (result.type === 'invalid_selector' && lines > 0) break;

      return { kind: 'failed' };
    }

    if (!isString(result.content)) return { kind: 'failed' };

    if (result.content === '') break;
    content += result.content;

    if (Buffer.byteLength(content, 'utf8') >= INSTRUCTION_FILE_BYTE_LIMIT) {
      const cut = cutToByteLimit(content, INSTRUCTION_FILE_BYTE_LIMIT);

      // Dropping collected bytes is a truncation even when the probed size is
      // stale (a file that grew after the probe); a file of exactly the limit
      // loses nothing and falls back to the probed size.
      if (cut.length === content.length) return loaded(candidate, cut);

      return {
        kind: 'loaded',
        content: cut,
        truncated: true,
        omittedBytes: Math.max(
          1,
          candidate.size - Buffer.byteLength(cut, 'utf8'),
        ),
      };
    }

    const added = result.content.split('\n').length - 1;

    if (!isNumber(result.nextOffset) || added === 0) break;
    lines += added;
  }

  return loaded(candidate, content);
}
