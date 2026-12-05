import type { SshClient } from '../../ssh/ssh-client';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { PromptImportPartsRepository } from '../../chats/prompt-import-parts.repository';
import {
  PROMPT_IMPORT_KNOWLEDGE_CANCELLED,
  PROMPT_IMPORT_WORK_MS,
  resolvePromptImports as resolvePromptImportTargets,
  type PromptImportRequest,
} from '../../prompt-imports/prompt-imports';
import {
  createPromptImportsItem,
  promptImportMediaKey,
} from '../../chats/prompt-imports-item';
import { createToolMediaStore } from '../../media/tool-media-store';
import { MediaService } from '../../media/media.service';
import {
  type KnowledgeToolResolver,
  type ToolContext,
  type ToolResult,
} from '../../tools/types';
import { partsToText, type MessagePart } from '../../chats/context-builder';
import {
  machineInstructionAvailability,
  machineInstructionWorld,
} from '../context/machine-workspace';
import { previewCall } from '../../tools/permissions';
import { runTool } from '../../tools/runner';
import { systemReadTool } from '../../tools/registry';
import { probeMachinePromptTarget } from '../context/machine-prompt-probe';
import { mediaLocator, parseMediaLocator } from '../../media/media-locator';
import {
  ORIGIN_INSTRUCTIONS,
  ORIGIN_PROMPT_IMPORT,
  type ToolActivityOrigin,
} from '../run-events/tool-activity-origin';
import { renderToolResultText } from '../../tools/model-text';
import {
  KNOWLEDGE_LOCATOR_SCHEME,
  formatKnowledgeLocator,
  parseKnowledgeLocator,
  resolveKnowledgeLocator,
} from '../../knowledge/knowledge-locator';
import { KnowledgeFilesystemError } from '../../knowledge/knowledge-filesystem';
import { type WorkspaceRootCell } from '../../machines/workspace-path';
import { type PermissionMode } from '../../db/schema/permission-mode';
import {
  derivePromptImportTriggers,
  type PromptImportTriggerGates,
} from '../../prompt-imports/prompt-import-triggers';
import { type ReadPage } from '../../instructions/instruction-files';
import {
  IN_RUN_CONTEXT_PRODUCER,
  type InRunAttempt,
  type InRunContextProducer,
  type PromptImportTrigger,
} from '../in-run-context-items';
import { createKnowledgeInstructionProbe } from '../../knowledge/knowledge-instruction-probe';
import { instructionsSeenPaths } from '../../chats/instructions-item';
import { placeRailPart } from '../context/turn-git';
import { type PermissionDecision } from '../../db/schema';
import { type DerivedDecisionRecord } from '../../tools/permissions';
import { appendDerivedDecision } from './append-derived-decision';
import { type RetainedMedia } from '../../media/attempt-media';
import { TenantDbService } from '../../db/tenant-db.service';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { KnowledgeToolRuntimeResolver } from '../../knowledge/knowledge-tool-runtime-resolver';
import { AttemptSystemReads } from './attempt-system-reads.service';
import { SshTransport } from '../../ssh/ssh-transport.service';
import { MachineConnector } from '../../machines/machine-connector.service';
import type {
  ExecuteRunInput,
  InstanceConfigWithIdentity,
  TurnInstructions,
  WorkspacePreparation,
} from '../run-execution.service';

type PromptImportStep = {
  readonly input: ExecuteRunInput;
  readonly attemptId: string;
  readonly nativeDeliverySequence: number;
  readonly workspaceRoot: WorkspaceRootCell;
  readonly effectivePermissionMode: PermissionMode;
  readonly skillSelection: ReadonlySet<string>;
  readonly detaching: boolean;
  /** The attempt's retained media, keyed by marker. */
  readonly retainedMedia: Map<string, RetainedMedia>;
  /** Whether this Run follows up an earlier Run of the same turn. */
  readonly followUp: boolean;
};

@Injectable()
export class AttemptInstructionFiles {
  /** The process-wide `ssh://` client; absent without the `ssh` section. */
  private readonly sshClient: SshClient | undefined;

  constructor(
    private readonly tenantDb: TenantDbService,
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    @Inject(KnowledgeToolRuntimeResolver)
    private readonly knowledgeResolver: KnowledgeToolResolver,
    private readonly systemReads: AttemptSystemReads,
    sshTransport: SshTransport,
    @Optional()
    @Inject(MachineConnector)
    private readonly machineConnector?: MachineConnector,
    @Optional()
    @Inject(IN_RUN_CONTEXT_PRODUCER)
    private readonly inRunProducer?: InRunContextProducer,
  ) {
    this.sshClient = sshTransport.client;
  }

  /**
   * Import the locators the owner marked in the stored prompt before the first
   * model request (prompt-imports D6/D7). Every read goes through `runTool` with
   * the bound `read` declaration, so a target gets exactly the admission a model
   * `read` of it gets; the result persists as one rail item on the user message.
   * A detaching attempt, a Run without `read`, and a Run whose earlier attempt
   * already persisted its item import nothing.
   */
  async resolvePromptImports(step: PromptImportStep): Promise<void> {
    const { input } = step;

    const readAllowed =
      this.instanceConfig.config.tools.allowed.includes('read');

    if (step.detaching || !readAllowed) return;

    const message = {
      id: input.userMessage.id,
      chatId: input.chatId,
      runId: input.runId,
    };

    // A follow-up Run reuses the item an earlier Run of the turn stored and
    // reads no target again, so it asks for any Run of the message rather than
    // this one (turn-actions D8).
    const { stored, retainedBefore } = await this.tenantDb.runAs(
      input.userId,
      async (tx) => {
        const repository = new PromptImportPartsRepository(tx);

        return {
          stored: await repository.find({
            id: message.id,
            chatId: message.chatId,
            ...(!step.followUp && { runId: message.runId }),
          }),
          retainedBefore: await repository.retainedBase64(message),
        };
      },
    );

    // Presence is authoritative even when an older reader cannot decode payload.
    if (stored !== undefined) return;

    const { outcomes, omitted } = await resolvePromptImportTargets(
      this.promptImportRequest(step),
    );

    // An aborted attempt publishes nothing; the abort settles the Run.
    if (input.abortSignal?.aborted) return;

    if (outcomes.length === 0 && omitted.length === 0) return;

    const item = createPromptImportsItem({
      runId: input.runId,
      outcomes,
      omitted,
      retained: step.retainedMedia,
      retainedBefore,
    });

    // An omitted target's read may have kept its bytes before the output bound
    // dropped it, and nothing in the item names them.
    for (const { target } of omitted) {
      step.retainedMedia.delete(promptImportMediaKey(input.runId, target));
    }

    await this.tenantDb.runAs(input.userId, (tx) =>
      new PromptImportPartsRepository(tx).appendForRun({ ...message, item }),
    );
  }

  /**
   * The ports the resolution module runs against, all built from the system
   * read context: the same silent `read` pre-evaluation the instruction loader
   * uses, the same native-executor and Knowledge-root gates, an owner-scoped
   * Knowledge probe, and the owner's media, which answers the `media://` probe
   * and decodes an image or PDF without storing it, holding its bytes in the
   * attempt's memory under its entry's key (vision-media D8, pdf-media D9).
   */
  private promptImportRequest(step: PromptImportStep): PromptImportRequest {
    const { input } = step;

    // One signal bounds the whole pass: the Run's abort, or the work budget
    // measured from now. In-flight reads run under it.
    const signal = AbortSignal.any([
      ...(input.abortSignal ? [input.abortSignal] : []),
      AbortSignal.timeout(PROMPT_IMPORT_WORK_MS),
    ]);

    const media = createToolMediaStore(
      new MediaService(this.tenantDb),
      input.userId,
      step.retainedMedia,
    );

    const context: ToolContext = {
      ...this.systemReads.buildSystemReadContext(
        input,
        step.nativeDeliverySequence,
        step.workspaceRoot,
        step.effectivePermissionMode,
        step.attemptId,
      ),
      skillSelection: step.skillSelection,
      abortSignal: signal,
      media,
    };

    return {
      text: partsToText(input.userMessage.parts),
      signal,
      workspaceRoot: step.workspaceRoot.current(),
      localMachine: context.localMachine,
      defaultMachine: context.defaultMachine,
      knowledgeAvailable: this.knowledgeInstructionsLoadable(),
      machineAvailable: machineInstructionAvailability({
        connector: this.machineConnector,
        toolAllowlist: this.instanceConfig.config.tools.allowed,
      }),
      sshAvailable:
        this.sshClient !== undefined &&
        this.instanceConfig.config.tools.allowed.includes('read'),
      admitsRead: (path) => previewCall(systemReadTool(), { path }, context),
      probeMachine: (name, path) =>
        probeMachinePromptTarget(
          this.machineConnector,
          {
            runId: input.runId,
            deliverySequence: step.nativeDeliverySequence,
            signal: context.abortSignal,
          },
          { name, path },
        ),
      probeKnowledge: (locator) => this.probePromptKnowledge(context, locator),
      probeMedia: async (locator) => {
        const id = parseMediaLocator(locator);

        if (id === undefined) return undefined;

        return (await media.findMedia(id)) === undefined
          ? undefined
          : mediaLocator(id);
      },
      readImport: async (path, ordinal, locator) => {
        const key = promptImportMediaKey(input.runId, locator);

        const { result, admission } = await this.readTurnInstructionPage(
          input,
          {
            ...context,
            media: {
              ...media,
              readMedia: (submitted) => media.readMedia(submitted, key),
            },
          },
          path,
          ['prompt-import', input.runId, step.attemptId, ordinal].join('-'),
          ORIGIN_PROMPT_IMPORT,
        );

        // The imported body is the same text the model receives for this
        // read (prompt-imports "Imported results equal native read output").
        return {
          result,
          text: renderToolResultText('read', result),
          admission,
        };
      },
      nowMs: () => Date.now(),
    };
  }

  /**
   * The canonical `kb://` locator of an existing target in the Run owner's own
   * Spaces, or undefined when it cannot be found for that owner. Resolution
   * runs under the owner-scoped resolver, so another owner's Space is
   * indistinguishable from a missing one.
   */
  private async probePromptKnowledge(
    context: ToolContext,
    locator: string,
  ): Promise<string | undefined | typeof PROMPT_IMPORT_KNOWLEDGE_CANCELLED> {
    const rest = locator.slice(`${KNOWLEDGE_LOCATOR_SCHEME}://`.length);
    const parsed = parseKnowledgeLocator(rest);

    if ('type' in parsed) return undefined;

    try {
      const target = await resolveKnowledgeLocator(context, locator, rest);

      return 'status' in target ? undefined : formatKnowledgeLocator(parsed);
    } catch (error) {
      if (
        error instanceof KnowledgeFilesystemError &&
        error.code === 'knowledge_cancelled'
      ) {
        return PROMPT_IMPORT_KNOWLEDGE_CANCELLED;
      }

      throw error;
    }
  }

  /**
   * Whether KNOWLEDGE SPACE instruction files may load: the `read` allowlist,
   * and a configured `knowledge.root`. No native executor is needed, because
   * a Space candidate is resolved and read through the owner-scoped Knowledge
   * capability rather than a Machine.
   */
  private knowledgeInstructionsLoadable(): boolean {
    const config = this.instanceConfig.config;

    return (
      config.knowledge.root !== undefined &&
      config.tools.allowed.includes('read')
    );
  }

  /**
   * The accepted-turn instructions load (D5): the live binding's root chain,
   * staged before the first request when any file of it is not already in
   * effective context, together with the chains the Run's prompt imports
   * trigger. Computed outside every database transaction, because probing and
   * reading candidates is filesystem and tool work.
   */
  async loadTurnInstructions(
    input: ExecuteRunInput,
    preparation: WorkspacePreparation,
    workspaceRoot: WorkspaceRootCell,
    effectivePermissionMode: PermissionMode,
    nativeDeliverySequence: number,
    attemptId: string,
    seenInstructionPaths: ReadonlySet<string>,
    stagedParts: Array<MessagePart>,
  ): Promise<TurnInstructions> {
    const gates = {
      knowledge: this.knowledgeInstructionsLoadable(),
      machine: machineInstructionAvailability({
        connector: this.machineConnector,
        toolAllowlist: this.instanceConfig.config.tools.allowed,
      }),
    };

    const toolContext =
      gates.knowledge || gates.machine
        ? this.systemReads.buildSystemReadContext(
            input,
            nativeDeliverySequence,
            workspaceRoot,
            effectivePermissionMode,
            attemptId,
          )
        : undefined;

    // One allocator per attempt, shared by the accepted-turn load and the
    // attempt's in-Run steps, so two reads never collide in the event log.
    let ordinal = 0;

    const nextToolCallId = (): string => {
      ordinal += 1;

      return `instructions-${input.runId}-${attemptId}-${ordinal}`;
    };

    const turn: TurnInstructions = {
      root: preparation.root,
      ...this.turnInstructionWorlds(input, toolContext, gates, nextToolCallId),
      promptImportTriggers: preparation.detaching
        ? []
        : await this.promptImportInstructionTriggers(input, gates),
      nextToolCallId,
      part: undefined,
      seenCanonicalPaths: seenInstructionPaths,
    };

    // The load runs through the same door a compaction rebuild does, so
    // "before the first request" and "against the rebuilt history" cannot
    // drift apart.
    await this.refreshTurnInstructions(
      turn,
      stagedParts,
      input,
      seenInstructionPaths,
    );

    return turn;
  }

  /**
   * The worlds the accepted-turn load may read in, one audited reader for
   * all: the Knowledge world only with a configured Knowledge root, and the
   * Machine world only with a configured Machine, so a trigger whose world
   * this Run may not load is ignored before anything is probed.
   */
  private turnInstructionWorlds(
    input: ExecuteRunInput,
    toolContext: ToolContext | undefined,
    gates: PromptImportTriggerGates,
    nextToolCallId: () => string,
  ): Pick<TurnInstructions, 'knowledge' | 'machines' | 'admitsRead'> {
    if (toolContext === undefined) {
      return {
        knowledge: undefined,
        machines: undefined,
        admitsRead: undefined,
      };
    }

    const readPage: ReadPage = async (selectorPath, canonicalPath) =>
      (
        await this.readTurnInstructionPage(
          input,
          toolContext,
          selectorPath,
          nextToolCallId(),
          ORIGIN_INSTRUCTIONS,
          canonicalPath,
        )
      ).result;

    return {
      knowledge: this.knowledgeInstructionWorld(input, readPage),
      machines: machineInstructionWorld({
        enabled: gates.machine,
        connector: this.machineConnector,
        readPage,
        identity: {
          runId: input.runId,
          deliverySequence: toolContext.nativeDeliverySequence,
          signal: input.abortSignal,
        },
      }),
      admitsRead: (path) =>
        previewCall(systemReadTool(), { path }, toolContext),
    };
  }

  /**
   * The triggers of the Run's persisted prompt-imports item, recomputed on
   * every attempt: a retry after a binding switch stages the same load,
   * because a resolved path is absolute and never projected again.
   */
  private async promptImportInstructionTriggers(
    input: ExecuteRunInput,
    gates: PromptImportTriggerGates,
  ): Promise<ReadonlyArray<PromptImportTrigger>> {
    if (this.inRunProducer?.prepareTurn === undefined) return [];

    if (!gates.knowledge && !gates.machine) return [];

    const stored = await this.tenantDb.runAs(input.userId, (tx) =>
      new PromptImportPartsRepository(tx).find({
        id: input.userMessage.id,
        chatId: input.chatId,
        runId: input.runId,
      }),
    );

    const payload = stored?.data.payload;

    return payload === undefined
      ? []
      : derivePromptImportTriggers(payload.imports, gates);
  }

  /**
   * The Knowledge world one attempt may load Space candidates in: absent
   * without `read` and a configured Knowledge root, else the audited page
   * reader and the owner-scoped Space probe.
   */
  knowledgeInstructionWorld(
    input: ExecuteRunInput,
    readPage: ReadPage,
  ): InRunAttempt['knowledge'] {
    if (!this.knowledgeInstructionsLoadable()) return undefined;

    return {
      readPage,
      probe: createKnowledgeInstructionProbe({
        resolver: this.knowledgeResolver,
        ownerUserId: input.userId,
        signal: input.abortSignal,
      }),
    };
  }

  /**
   * Recomputes the accepted-turn bundle against the attempt's effective
   * history before the first request and whenever that history is rebuilt. The
   * rebuild decides the seen set — the item this attempt staged can no longer
   * be what makes its files seen, and a file the rebuilt history discloses must
   * not be staged again. The staged item is replaced in place, where both
   * holders of the staged array — the request assembly and the dispatch
   * transaction that stores it — see the same content.
   */
  async refreshTurnInstructions(
    turn: TurnInstructions,
    stagedParts: Array<MessagePart>,
    input: ExecuteRunInput,
    seenCanonicalPaths: ReadonlySet<string>,
  ): Promise<void> {
    const producer = this.inRunProducer;
    const admitsRead = turn.admitsRead;

    // The root load needs a binding; a prompt-import trigger needs none. A
    // trigger whose world this Run may not load is ignored by the producer.
    if (
      producer?.prepareTurn === undefined ||
      admitsRead === undefined ||
      (turn.root === undefined && turn.promptImportTriggers.length === 0)
    ) {
      return;
    }

    const localMachine = this.machineConnector?.localMachine();
    const defaultMachine = this.machineConnector?.defaultMachine();

    const part = await producer.prepareTurn({
      runId: input.runId,
      workspaceRoot: turn.root,
      admitsRead,
      knowledge: turn.knowledge,
      machines: turn.machines,
      promptImportTriggers: turn.promptImportTriggers,
      seenKeys: seenCanonicalPaths,
      ...(localMachine !== undefined && { localMachine }),
      ...(defaultMachine !== undefined && { defaultMachine }),
      abortSignal: input.abortSignal,
    });

    const previous = turn.part;

    if (previous !== undefined) {
      const index = stagedParts.indexOf(previous);

      if (index >= 0) stagedParts.splice(index, 1);
    }

    turn.part = part;
    // The item's `files` payload names the canonical paths it discloses; the
    // producer keeps no per-attempt state for the caller to ask.
    turn.seenCanonicalPaths =
      part === undefined
        ? seenCanonicalPaths
        : new Set([...seenCanonicalPaths, ...instructionsSeenPaths([part])]);

    if (part !== undefined) placeRailPart(stagedParts, part);
  }

  /**
   * One audited system-origin page read: the accepted-turn instructions load
   * and the prompt imports. Preparation has no attempt tool closure to join,
   * so this records the same requested/started/completed triple a model read
   * does directly, carrying `origin`; an attempt aborted here publishes neither
   * the item nor an open call. `admission` is the decision the read group
   * reached, absent when the call was refused before any decision.
   */
  private async readTurnInstructionPage(
    input: ExecuteRunInput,
    toolContext: ToolContext,
    selectorPath: string,
    toolCallId: string,
    origin: ToolActivityOrigin,
    canonicalPath?: string,
  ): Promise<{
    result: ToolResult;
    admission: PermissionDecision | undefined;
  }> {
    const toolInput = { path: selectorPath };
    const derivedDecisions: Array<DerivedDecisionRecord> = [];
    let admission: PermissionDecision | undefined;

    const observed = await runTool(
      systemReadTool(),
      toolInput,
      {
        ...toolContext,
        toolCallId,
        canonicalReadPath: canonicalPath,
        onDerivedDecision: (decision) =>
          appendDerivedDecision(derivedDecisions, decision),
      },
      this.instanceConfig.config.tools.callTimeoutSeconds,
      (decision) => {
        admission = decision;

        return this.systemReads.recordSystemReadAdmission(
          input,
          toolCallId,
          toolInput,
          origin,
          decision,
        );
      },
    );

    await this.systemReads.recordSystemReadCompletion(
      input,
      toolCallId,
      origin,
      observed,
      derivedDecisions,
    );

    return { result: observed, admission };
  }
}
