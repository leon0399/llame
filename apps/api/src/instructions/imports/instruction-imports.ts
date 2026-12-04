/**
 * Expansion of explicit instruction-file imports.
 *
 * The producer resolves trigger worlds and candidate chains; this module owns
 * the import marker's target resolution, bounded recursion, and the directory
 * chain an imported file implicitly activates.
 */

import { posix } from 'node:path';

import {
  importTargets,
  isLocalImportTarget,
  MAX_IMPORT_HOPS,
} from '../../import-markers/import-markers';
import {
  KNOWLEDGE_LOCATOR_SCHEME,
  parseKnowledgeLocator,
} from '../../knowledge/knowledge-locator';
import {
  formatMachineLocator,
  isMachineLocator,
  parseMachineLocator,
} from '../../locators/machine-locator';
import type { LoadedInstructionFile } from '../../chats/instructions-item';
import {
  instructionPage,
  parentKey,
  readInstructionFile,
  selectCandidates,
  chainDirectories,
  type InstructionCandidate,
  type InstructionScope,
  type ReadPage,
} from '../instruction-files';

/** The files and seen keys shared by one trigger set. */
export interface InstructionImportCollector {
  /** The attempt's seen keys, plus every canonical path loaded so far. */
  readonly keys: Set<string>;
  /** The selected candidate paths and import locators already attempted. */
  readonly attempted: Set<string>;
  readonly files: Array<LoadedInstructionFile>;
  readonly denied: Array<string>;
}

/** One world an instruction trigger set walks. */
export interface InstructionImportGroup {
  readonly scope: InstructionScope;
  readonly page: ReadPage;
  readonly admitsRead: (path: string) => boolean;
  readonly directories: Map<string, ReadonlySet<string>>;
  /** A Space group's files are owner-maintained Knowledge content. */
  readonly knowledge: boolean;
  /** The one conventional environment-guidance address, outside the chain. */
  readonly instructionFile?: string;
}

/** State shared by one world's chain and its recursive imports. */
export interface InstructionImportState {
  readonly collector: InstructionImportCollector;
  readonly group: InstructionImportGroup;
  /** Canonical files directly disclosed in each trigger directory. */
  readonly disclosed: ReadonlyMap<string, ReadonlySet<string>>;
  readonly abortSignal: AbortSignal | undefined;
}

interface ResolvedImport {
  readonly key: string;
  readonly path: string;
}

const EMPTY_DISCLOSED: ReadonlySet<string> = new Set<string>();

function resolveImport(
  group: InstructionImportGroup,
  importer: string,
  target: string,
): ResolvedImport | undefined {
  if (!isLocalImportTarget(target)) return undefined;

  if (!group.knowledge) {
    const machine = isMachineLocator(importer)
      ? parseMachineLocator(importer)
      : undefined;

    if (machine?.kind !== 'path') return undefined;

    // A file inside a Machine imports inside that Machine: the target is
    // addressed in the Machine's own key space, its `..` segments resolve
    // there, and the block is named by the canonical locator of the file the
    // Machine actually read.
    const key = target.startsWith('/')
      ? posix.normalize(target)
      : posix.resolve(posix.dirname(machine.path), target);

    const path = formatMachineLocator(machine.name, key);

    return path === undefined ? undefined : { key, path };
  }

  if (target.startsWith('/')) return undefined;
  const base = candidateDirectory(group, importer);

  if (base === undefined) return undefined;
  const key = posix.normalize(posix.join(base, target));

  if (key === '..' || key.startsWith('../')) return undefined;
  const relativePath = key === '.' ? '' : key;

  return {
    key: relativePath,
    path: group.scope.label(relativePath),
  };
}

function candidateDirectory(
  group: InstructionImportGroup,
  path: string,
): string | undefined {
  // A Machine file is named by its canonical locator, so the directory it
  // activates is the absolute Machine path every other Machine key uses.
  if (!group.knowledge) {
    const machine = isMachineLocator(path)
      ? parseMachineLocator(path)
      : undefined;

    return machine?.kind === 'path' ? parentKey(machine.path, '/') : undefined;
  }

  const prefix = `${KNOWLEDGE_LOCATOR_SCHEME}://`;
  const parsed = parseKnowledgeLocator(path.slice(prefix.length));

  if ('type' in parsed) return undefined;

  return parsed.relativePath === undefined
    ? group.scope.root
    : parentKey(parsed.relativePath, group.scope.root);
}

/**
 * A disclosed file is excluded only when the import's lexical parent or its
 * canonical file's parent is the directory named by the read. A disclosure
 * filed under a symlinked directory the import does not traverse (for example,
 * a read through a link followed by an import through the real path or another
 * link) is not matched, so the file may load as a separate block.
 */
function disclosedForImport(
  state: InstructionImportState,
  path: string,
  canonicalPath: string,
): ReadonlySet<string> {
  const lexical = disclosedIn(state, path);

  if (canonicalPath === path) return lexical;
  const canonical = disclosedIn(state, canonicalPath);

  if (lexical.size === 0) return canonical;

  if (canonical.size === 0) return lexical;

  return new Set([...lexical, ...canonical]);
}

function disclosedIn(
  state: InstructionImportState,
  path: string,
): ReadonlySet<string> {
  const directory = candidateDirectory(state.group, path);

  return directory === undefined
    ? EMPTY_DISCLOSED
    : (state.disclosed.get(directory) ?? EMPTY_DISCLOSED);
}

function createLoadedInstructionFile(
  candidate: InstructionCandidate,
  read: Pick<LoadedInstructionFile, 'content' | 'truncated' | 'omittedBytes'>,
  knowledge: boolean,
  importedBy?: string,
): LoadedInstructionFile {
  const file = {
    path: candidate.path,
    canonicalPath: candidate.canonicalPath,
    content: read.content,
    truncated: read.truncated,
    omittedBytes: read.omittedBytes,
    knowledge,
    ...(candidate.machine === true && { machine: true }),
  };

  return importedBy === undefined ? file : { ...file, importedBy };
}

/** Guidance imports can touch disclosures from any root on their Machine. */
function machineGuidanceDisclosures(
  groups: ReadonlyArray<InstructionImportGroup>,
  path: string,
): ReadonlyMap<string, ReadonlySet<string>> {
  const disclosed = new Map<string, Set<string>>();

  for (const group of groups) {
    const key = group.instructionFile;

    if (key === undefined || group.scope.label(key) !== path) continue;

    for (const [directory, paths] of group.directories) {
      const merged = disclosed.get(directory) ?? new Set<string>();

      for (const canonical of paths) merged.add(canonical);
      disclosed.set(directory, merged);
    }
  }

  return disclosed;
}

/** Machine guidance uses the ordinary collector, ahead of directory chains. */
export async function loadMachineGuidance(
  groups: ReadonlyArray<InstructionImportGroup>,
  collector: InstructionImportCollector,
  abortSignal: AbortSignal | undefined,
): Promise<void> {
  const probed = new Set<string>();

  for (const group of groups) {
    const key = group.instructionFile;

    if (key === undefined) continue;
    const path = group.scope.label(key);

    if (probed.has(path)) continue;
    probed.add(path);
    abortSignal?.throwIfAborted();
    const probe = await group.scope.probe(key);

    if (probe.kind !== 'file') continue;

    const disclosed = machineGuidanceDisclosures(groups, path);

    await collectInstructionCandidate(
      { collector, group, disclosed, abortSignal },
      {
        path,
        canonicalPath: probe.canonicalPath,
        size: probe.size,
        machine: true,
      },
      disclosed.get(posix.dirname(key)) ?? EMPTY_DISCLOSED,
      {
        hop: 0,
        canonicalPath:
          probe.canonicalPath !== path ? probe.canonicalPath : undefined,
      },
    );
  }
}

/** Reads one candidate into the collector, unless it is disclosed or seen. */
export async function collectInstructionCandidate(
  state: InstructionImportState,
  candidate: InstructionCandidate,
  disclosed: ReadonlySet<string>,
  origin: { hop: number; importedBy?: string; canonicalPath?: string },
): Promise<void> {
  const { collector, group } = state;

  if (collector.keys.has(candidate.canonicalPath)) return;

  if (disclosed.has(candidate.canonicalPath)) return;

  if (collector.attempted.has(candidate.path)) return;
  collector.attempted.add(candidate.path);

  const read = await readInstructionFile(
    candidate,
    group.page,
    origin.canonicalPath,
  );

  if (read.kind === 'denied') {
    collector.denied.push(candidate.path);

    return;
  }

  if (read.kind === 'failed') return;

  if (read.content.length === 0) return;
  collector.keys.add(candidate.canonicalPath);
  collector.files.push(
    createLoadedInstructionFile(
      candidate,
      read,
      group.knowledge,
      origin.importedBy,
    ),
  );

  if (origin.importedBy !== undefined) {
    const directory = candidateDirectory(group, candidate.path);

    if (directory !== undefined) await loadDirectoryChain(state, directory);
  }

  await expandImports(state, candidate.path, read.content, origin.hop);
}

async function loadResolvedImport(
  state: InstructionImportState,
  importer: string,
  resolved: ResolvedImport,
  hop: number,
): Promise<void> {
  const { collector, group } = state;

  if (collector.attempted.has(resolved.path)) return;
  const readPath = instructionPage(resolved.path, 1);

  if (!group.admitsRead(readPath)) {
    collector.attempted.add(resolved.path);
    await group.page(readPath);
    collector.denied.push(resolved.path);

    return;
  }

  const probe = await group.scope.probe(resolved.key);

  if (probe.kind !== 'file') {
    collector.attempted.add(resolved.path);

    return;
  }

  const canonicalPath =
    probe.canonicalPath !== resolved.path ? probe.canonicalPath : undefined;

  const candidate: InstructionCandidate = {
    path: resolved.path,
    canonicalPath: probe.canonicalPath,
    size: probe.size,
  };

  const disclosed = disclosedForImport(
    state,
    resolved.path,
    probe.canonicalPath,
  );

  await collectInstructionCandidate(state, candidate, disclosed, {
    hop: hop + 1,
    importedBy: importer,
    canonicalPath,
  });
  collector.attempted.add(resolved.path);
}

async function expandImports(
  state: InstructionImportState,
  importer: string,
  content: string,
  hop: number,
): Promise<void> {
  if (hop >= MAX_IMPORT_HOPS) return;

  for (const target of importTargets(content)) {
    state.abortSignal?.throwIfAborted();
    const resolved = resolveImport(state.group, importer, target);

    if (resolved !== undefined) {
      await loadResolvedImport(state, importer, resolved, hop);
    }
  }
}

/**
 * Walk an imported file's directory as a native trigger. Chain candidates are
 * fresh roots for hop counting, and explicit imports inherit the directory's
 * world, disclosed set, and the bundle's seen set.
 */
async function loadDirectoryChain(
  state: InstructionImportState,
  directory: string,
): Promise<void> {
  const { group } = state;

  for (const chainDirectory of chainDirectories(group.scope, directory)) {
    state.abortSignal?.throwIfAborted();
    const disclosed = state.disclosed.get(chainDirectory) ?? EMPTY_DISCLOSED;
    const candidates = await selectCandidates(group.scope, chainDirectory);

    for (const candidate of candidates) {
      state.abortSignal?.throwIfAborted();
      await collectInstructionCandidate(state, candidate, disclosed, {
        hop: 0,
      });
    }
  }
}
