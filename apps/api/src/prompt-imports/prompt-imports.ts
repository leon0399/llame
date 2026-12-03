/**
 * Resolution of the import markers in an owner's prompt (prompt-imports
 * D6-D7). The module decides which markers become audited `read` calls and
 * bounds the work; the caller supplies the ports (admission pre-evaluation,
 * existence probes, the audited read) and persists the result.
 */

import { parsePathScheme } from '@workspace/native-file-tools';

import {
  neutralizeImportBody,
  promptImportMedia,
  type PromptImportOmission,
  type PromptImportOutcome,
} from '../chats/prompt-imports-item';
import { KnowledgeFilesystemError } from '../knowledge/knowledge-filesystem';
import { importTargets } from '../import-markers/import-markers';
import { CHAT_SCHEME } from '../chats/chat-locator';
import { KNOWLEDGE_LOCATOR_SCHEME } from '../knowledge/knowledge-locator';
import { JOB_SCHEME } from '../jobs/job-locator';
import { MACHINE_SCHEME } from '../machines/machine-locator';
import { MEDIA_LOCATOR_SCHEME } from '../media/media-locator';
import { SSH_SCHEME } from '../ssh/ssh-locator';
import { readAcceptsScheme } from '../tools/native-files';
import { ARTIFACT_SCHEME } from '../tools/artifact-locator';
import { type ToolResult } from '../tools/types';
import {
  type MachineTarget,
  resolveMachinePath,
} from '../machines/workspace-path';
import type { PermissionDecision } from '../db/schema';

/** Distinct markers considered per prompt; later ones stay prose, unprobed. */
export const MAX_PROMPT_IMPORT_MARKERS = 64;

/** Probe survivors and no-probe targets read per prompt. */
export const MAX_PROMPT_IMPORT_READS = 8;

/** Aggregate UTF-8 bytes of imported bodies. */
export const MAX_PROMPT_IMPORT_BYTES = 128 * 1024;

/** Work budget, probes included. */
export const PROMPT_IMPORT_WORK_MS = 30_000;

/**
 * A Knowledge probe can be cancelled after the resolver has entered the
 * filesystem. It closes this pass without turning the cancellation into a
 * failed import.
 */
export const PROMPT_IMPORT_KNOWLEDGE_CANCELLED = Symbol(
  'prompt-import-knowledge-cancelled',
);

const KNOWLEDGE_PREFIX = `${KNOWLEDGE_LOCATOR_SCHEME}://`;

export type PromptImportRequest = {
  readonly text: string;
  /**
   * Closes on Run abort or when the work budget runs out. In-flight reads run
   * under it, and once it is aborted no further read is issued.
   */
  readonly signal: AbortSignal;
  readonly workspaceRoot: string | undefined;
  /** `machines.local`: the Machine a bare path may name when nothing else does. */
  readonly localMachine: string | undefined;
  /** `machines.default`: the current Machine when no Workspace is bound. */
  readonly defaultMachine: string | undefined;
  readonly knowledgeAvailable: boolean;
  /** Whether the Run may reach the configured Machines at all. */
  readonly machineAvailable: boolean;
  /** Whether `ssh://` is enabled and `read` allowlisted (ssh-locator D6a). */
  readonly sshAvailable: boolean;
  /** Silent `read`-group pre-evaluation of the exact string the read submits. */
  readonly admitsRead: (path: string) => boolean;
  /**
   * The canonical Machine locator when `path` exists on `name`, and undefined
   * when it does not or the Machine is unreachable alike. `path` is the
   * locator's absolute Machine path, without its read selector.
   */
  readonly probeMachine: (
    name: string,
    path: string,
  ) => Promise<string | undefined>;
  /** The canonical `kb://` locator when the resource exists for the owner. */
  readonly probeKnowledge: (
    locatorWithoutSelector: string,
  ) => Promise<string | undefined | typeof PROMPT_IMPORT_KNOWLEDGE_CANCELLED>;
  /**
   * The canonical `media://` locator when the Run owner stores that image;
   * undefined for an unknown or another owner's id alike.
   */
  readonly probeMedia: (
    locatorWithoutSelector: string,
  ) => Promise<string | undefined>;
  /**
   * One audited read. `ordinal` is the target's position among the distinct
   * markers, so a target keeps its call identity across retries; `locator` is
   * the target as written, its entry's locator, which keys an unstored image
   * in the attempt's memory (vision-media D8). `admission` is the decision the
   * read group reached, absent when the call never got that far.
   */
  readonly readImport: (
    path: string,
    ordinal: number,
    locator: string,
  ) => Promise<{
    result: ToolResult;
    text: string;
    admission: PermissionDecision | undefined;
  }>;
  readonly nowMs: () => number;
};

export type PromptImportResolution = {
  outcomes: Array<PromptImportOutcome>;
  omitted: Array<PromptImportOmission>;
};

type ImportPlan =
  | { readonly kind: 'direct'; readonly readPath: string }
  | {
      readonly kind: 'machine';
      /** The configured Machine the locator names. */
      readonly name: string;
      /** Decoded absolute Machine path, without the read selector. */
      readonly machinePath: string;
      /** A read selector split off the target, exactly as written. */
      readonly selector?: string;
      /** The canonical locator the read submits. */
      readonly readPath: string;
    }
  | { readonly kind: 'knowledge'; readonly readPath: string }
  | { readonly kind: 'media'; readonly readPath: string };

type ImportRun = PromptImportResolution & {
  readonly request: PromptImportRequest;
  readonly startedAt: number;
  reads: number;
  bytes: number;
  outputFull: boolean;
  knowledgeProbeCancelled: boolean;
};

/**
 * Resolve, probe, and read the markers of one prompt, in first-occurrence
 * order, inside the count, output, and work bounds.
 */
export async function resolvePromptImports(
  request: PromptImportRequest,
): Promise<PromptImportResolution> {
  const run: ImportRun = {
    request,
    startedAt: request.nowMs(),
    outcomes: [],
    omitted: [],
    reads: 0,
    bytes: 0,
    outputFull: false,
    knowledgeProbeCancelled: false,
  };

  const targets = importTargets(request.text).slice(
    0,
    MAX_PROMPT_IMPORT_MARKERS,
  );

  for (const [ordinal, target] of targets.entries()) {
    try {
      const plan = planTarget(request, target);

      if (plan !== undefined) await handleTarget(run, target, ordinal, plan);
    } catch (error) {
      if (!isKnowledgeCancellation(error)) throw error;
      run.knowledgeProbeCancelled = true;
    }
  }

  return { outcomes: run.outcomes, omitted: run.omitted };
}

/** The read a target would perform, or `undefined` when it stays prose. */
function planTarget(
  request: PromptImportRequest,
  target: string,
): ImportPlan | undefined {
  if (target.startsWith('~/')) return undefined;

  const resolved = resolveMachinePath(target, {
    workspaceRoot: request.workspaceRoot,
    defaultMachine: request.defaultMachine,
    localMachine: request.localMachine,
  });

  if (resolved.kind === 'machine') return planMachineTarget(request, resolved);

  if (resolved.kind === 'invalid') return undefined;
  const scheme = parsePathScheme(target);

  return scheme === undefined
    ? undefined
    : planScheme(request, scheme.scheme, target);
}

/**
 * One Machine target plans like any other: the same admission pre-evaluation
 * over the canonical locator a `read` submits, then a probe of the absolute
 * Machine path. The host Machine is an ordinary Machine here, so its targets
 * probe through its daemon exactly as a remote one's do. A refusal stays prose,
 * and a Machine this Run may not reach is never probed.
 */
function planMachineTarget(
  request: PromptImportRequest,
  target: MachineTarget,
): ImportPlan | undefined {
  if (!request.machineAvailable) return undefined;

  return {
    kind: 'machine',
    name: target.name,
    machinePath: target.path,
    ...(target.selector !== undefined && { selector: target.selector }),
    readPath: target.locator,
  };
}

type SchemePlanner = (
  request: PromptImportRequest,
  target: string,
) => ImportPlan | undefined;

const DIRECT: SchemePlanner = (_request, target) => ({
  kind: 'direct',
  readPath: target,
});

const PROSE: SchemePlanner = () => undefined;

/**
 * The schemes that plan other than the default, each with its reason. The
 * default is a direct read for every scheme native `read` dispatches, so a
 * scheme `read` gains never stays silent prose; an unregistered one stays
 * prose.
 */
const SCHEME_PLANNERS: ReadonlyMap<string, SchemePlanner> = new Map([
  [
    KNOWLEDGE_LOCATOR_SCHEME,
    (request, target) =>
      request.knowledgeAvailable
        ? { kind: 'knowledge', readPath: target }
        : undefined,
  ],
  [
    MEDIA_LOCATOR_SCHEME,
    (_request, target) => ({ kind: 'media', readPath: target }),
  ],
  // A listing form names no path to probe, so `read` itself admits it as web
  // does; no Machine is reached unless the Run may reach the configured ones.
  [
    MACHINE_SCHEME,
    (request, target) =>
      request.machineAvailable ? DIRECT(request, target) : undefined,
  ],
  // Chat locators address owner-scoped conversation data, never implicit
  // prompt imports; their markers remain prose without admission or reads.
  [CHAT_SCHEME, PROSE],
  // An artifact belongs to the current Chat, not to the prompt's author, so an
  // `@artifact://` marker stays prose (tool-result-artifacts D12).
  [ARTIFACT_SCHEME, PROSE],
  // A job belongs to the current Chat too, so `@job://` stays prose as well.
  [JOB_SCHEME, PROSE],
  // A probe would cost a connection and admission resolves asynchronously, so
  // `ssh://` reads directly like web: `read` itself admits it (ssh-locator D6a).
  [
    SSH_SCHEME,
    (request, target) =>
      request.sshAvailable ? DIRECT(request, target) : undefined,
  ],
]);

function planScheme(
  request: PromptImportRequest,
  scheme: string,
  target: string,
): ImportPlan | undefined {
  if (!readAcceptsScheme(scheme)) return undefined;

  return (SCHEME_PLANNERS.get(scheme) ?? DIRECT)(request, target);
}

async function handleTarget(
  run: ImportRun,
  target: string,
  ordinal: number,
  plan: ImportPlan,
): Promise<void> {
  if (plan.kind === 'direct') {
    return attemptRead(run, { target, ordinal, readPath: plan.readPath });
  }

  // A target behind a probe may be prose, so an expired work bound drops it
  // without a trace.
  if (workExpired(run)) return;

  if (!run.request.admitsRead(plan.readPath)) {
    // The audited denial runs without a probe, so existence never shows.
    await run.request.readImport(plan.readPath, ordinal, target);
    run.outcomes.push({ locator: target, outcome: 'denied' });

    return;
  }

  const probe = await probePlan(run, plan);

  if (probe === PROMPT_IMPORT_KNOWLEDGE_CANCELLED) {
    run.knowledgeProbeCancelled = true;

    return;
  }

  if (probe === undefined) return;

  return attemptRead(run, {
    target,
    ordinal,
    readPath: plan.readPath,
    probe,
  });
}

/**
 * What a probe found: the canonical locator of the file the read opens, and
 * whether the literal path matched.
 */
type ProbeResolution = {
  readonly resolved: string;
  readonly literal?: true;
};

/**
 * A Machine target probes its literal path first, as `read` does, then the
 * selector-free path: the daemon keeps literal-path precedence, so
 * `x.md:10-12` names the regular file `x.md:10-12` when one exists. The
 * resolved locator always names the file the read opens. Knowledge and media
 * locators have no literal colon, so only the selector-free locator is probed.
 */
async function probePlan(
  run: ImportRun,
  plan: Exclude<ImportPlan, { kind: 'direct' }>,
): Promise<
  ProbeResolution | undefined | typeof PROMPT_IMPORT_KNOWLEDGE_CANCELLED
> {
  const { request } = run;

  if (plan.kind === 'machine') {
    return probeMachineTarget(request, plan);
  }

  if (plan.kind === 'media') {
    return resolvedBy(
      await request.probeMedia(
        withoutSelector(plan.readPath, `${MEDIA_LOCATOR_SCHEME}://`),
      ),
    );
  }

  if (plan.kind === 'knowledge') {
    try {
      const found = await request.probeKnowledge(
        withoutSelector(plan.readPath, KNOWLEDGE_PREFIX),
      );

      return found === PROMPT_IMPORT_KNOWLEDGE_CANCELLED
        ? found
        : resolvedBy(found);
    } catch (error) {
      if (!isKnowledgeCancellation(error)) throw error;

      return PROMPT_IMPORT_KNOWLEDGE_CANCELLED;
    }
  }

  return undefined;
}

function resolvedBy(resolved: string | undefined): ProbeResolution | undefined {
  return resolved === undefined ? undefined : { resolved };
}

/**
 * The first probe that finds a file wins: the literal path a selector was
 * split from, then the selector-free path. The import read submits the
 * selector-bearing locator, and the daemon's literal-path precedence opens the
 * same file this probe resolved.
 */
async function probeMachineTarget(
  request: PromptImportRequest,
  plan: Extract<ImportPlan, { kind: 'machine' }>,
): Promise<ProbeResolution | undefined> {
  if (plan.selector !== undefined) {
    const literal = await request.probeMachine(
      plan.name,
      `${plan.machinePath}:${plan.selector}`,
    );

    if (literal !== undefined) return { resolved: literal, literal: true };
  }

  return resolvedBy(await request.probeMachine(plan.name, plan.machinePath));
}

/** `path` up to the first colon after its scheme's `prefix`. */
function withoutSelector(path: string, prefix: string): string {
  const colon = path.indexOf(':', prefix.length);

  return colon < 0 ? path : path.slice(0, colon);
}

type ReadAttempt = {
  readonly target: string;
  readonly ordinal: number;
  readonly readPath: string;
  readonly probe?: ProbeResolution;
};

function outcomeBase(attempt: ReadAttempt) {
  return { locator: attempt.target, ...attempt.probe };
}

/** The omission of a target a bound cut off, with its probe's literal bit. */
function omissionOf(attempt: ReadAttempt): PromptImportOmission {
  return {
    target: attempt.target,
    ...(attempt.probe?.literal === true && { literal: true }),
  };
}

/**
 * A read that did not succeed is denied when the read group refused it, omitted
 * when the Run or the budget cut it off rather than the target, else failed.
 */
function recordUnsuccessfulRead(
  run: ImportRun,
  attempt: ReadAttempt,
  admission: PermissionDecision | undefined,
): void {
  if (admission?.decision === 'reject') {
    run.outcomes.push({ ...outcomeBase(attempt), outcome: 'denied' });
  } else if (run.request.signal.aborted) {
    run.omitted.push(omissionOf(attempt));
  } else {
    run.outcomes.push({ ...outcomeBase(attempt), outcome: 'failed' });
  }
}

/**
 * One read of a probe survivor or no-probe target, unless a bound closed. A
 * media result counts as a read; only its serialized envelope counts toward
 * the output bound, never the binary bytes or an image thumbnail.
 */
async function attemptRead(
  run: ImportRun,
  attempt: ReadAttempt,
): Promise<void> {
  if (
    run.outputFull ||
    run.reads >= MAX_PROMPT_IMPORT_READS ||
    workExpired(run)
  ) {
    run.omitted.push(omissionOf(attempt));

    return;
  }

  run.reads += 1;

  const read = await run.request.readImport(
    attempt.readPath,
    attempt.ordinal,
    attempt.target,
  );

  const base = outcomeBase(attempt);

  if (read.result.status !== 'success') {
    recordUnsuccessfulRead(run, attempt, read.admission);

    return;
  }

  // The bound counts the body as the notice renders it, after neutralization;
  // measuring the raw text would let escaping push the item past the bound.
  const size = Buffer.byteLength(neutralizeImportBody(read.text), 'utf8');

  if (run.bytes + size > MAX_PROMPT_IMPORT_BYTES) {
    run.outputFull = true;
    run.omitted.push(omissionOf(attempt));

    return;
  }

  run.bytes += size;
  const attachment = promptImportMedia(read.result);
  run.outcomes.push({
    ...base,
    outcome: 'imported',
    body: read.text,
    ...(read.result['truncated'] === true && { truncated: true }),
    ...(attachment !== undefined && { attachment }),
  });
}

function workExpired(run: ImportRun): boolean {
  return (
    run.knowledgeProbeCancelled ||
    run.request.signal.aborted ||
    run.request.nowMs() - run.startedAt >= PROMPT_IMPORT_WORK_MS
  );
}

function isKnowledgeCancellation(
  error: unknown,
): error is KnowledgeFilesystemError {
  return (
    error instanceof KnowledgeFilesystemError &&
    error.code === 'knowledge_cancelled'
  );
}
