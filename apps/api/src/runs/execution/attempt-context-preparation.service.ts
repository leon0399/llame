import { AttemptSkillCatalogs } from './attempt-skill-catalogs.service';
import { AttemptStagedContextService } from './attempt-staged-context.service';
import {
  composeAttemptToolCatalog,
  finalizeEffectiveContext,
  type AttemptToolCatalog,
  type SystemPromptReceiptInput,
} from '../context/effective-context-resolver';
import type { Chat, Message, SkillCatalogBaseline } from '../../db/schema';
import { type ContinueState } from '../../chats/continue-projection';
import { TenantDbService, type Db } from '../../db/tenant-db.service';
import {
  deriveRecencyDigestState,
  type DigestState,
} from '../../chats/recency-digest-item';
import { gitToldState, type GitToldState } from '../../git-state/git-item';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type {
  AttemptPromptContext,
  AttemptPromptInputs,
  ExecuteRunInput,
  InstanceConfigWithIdentity,
  PreparedAttemptContext,
  RunModelCapability,
} from '../run-execution.service';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import {
  KnowledgeToolCandidateResolver,
  type KnowledgeToolCandidateResolverPort,
} from '../../knowledge/knowledge-tool-candidate-resolver';
import { type MachineWorkspaceState } from '../context/machine-workspace';
import { McpRuntimeService } from '../../mcp/mcp-runtime.service';
import {
  MemoryService,
  type MemorySettingsBindingResolver,
} from '../../memory/memory.service';
import { MessagesRepository } from '../../chats/chats-repository';
import { ModelContextExecutionError } from '../model-context-errors';
import {
  buildContext,
  type ModelRequestContext,
} from '../../chats/context-builder';
import { ModelsService } from '../../models/models.service';
import {
  PersonalizationService,
  type PromptUserResolver,
} from '../../personalization/personalization.service';
import { type ProjectBoundPayload } from '../project-selection';
import {
  type PromptUserInput,
  type SystemModelCatalogEntry,
} from '../../models/model-catalog';
import {
  createToolPromptRenderer,
  type RenderedPrompt,
  type ToolPromptRenderer,
} from '../../instance-config/prompt-loader';
import { RunsRepository } from '../runs-repository';
import { SystemPromptReceiptsRepository } from '../system-prompt-receipts.repository';
import { SystemPromptsService } from '../../system-prompts/system-prompts.service';
import {
  formatTemporalAnchor,
  resolveInstanceTimezone,
  type TemporalAnchor,
} from '../../prompts/temporal-anchor';
import {
  createToolCallIdMap,
  type ToolCallIdMap,
} from '../../chats/tool-call-ids';
import { ToolDescriptionRenderError } from '../../tools/turn-tool-catalog';
import {
  WorkspaceMcpClients,
  type WorkspaceMcpKey,
} from '../../mcp/workspace-mcp-clients';
import { hasProjectContextHistory } from '../persistence/project-selection.repository';
import { instructionsSeenPaths } from '../../chats/instructions-item';
import { isToolPromptId } from '../../prompts/tool-descriptions';
import { placeRailPart } from '../context/turn-git';
import { projectDigestEpochParts } from '../../chats/recency-digest-replay';
import {
  projectSnapshotText,
  selectProjectSnapshot,
} from '../../chats/project-item';
import { resolveConfigPath } from '../../instance-config/config-loader';
import { toContextCheckpoint } from '../../chats/context-item-producers';
import { toStoredMessages } from '../../compaction/compaction';
import {
  resolvePromptSections,
  type ResolvedPromptSection,
} from '../../prompts/prompt-section';

/**
 * Resolves everything one execution attempt sends before its first model
 * request: the system prompt, the tool catalog, the context rebuilt from
 * stored history, and the staged context items. Extracted from
 * `RunExecutionService`; statement order inside `prepareAttemptContext` is the
 * contract, and the wrapper is the only member that opens a transaction.
 */
@Injectable()
export class AttemptContextPreparation {
  private readonly logger = new Logger(AttemptContextPreparation.name);
  private readonly toolPromptRenderer: ToolPromptRenderer;
  /**
   * The prompt sections features contribute, resolved once from the resolved
   * configuration and handed to both prompt kinds, so the provider prompt cache
   * changes only when the operator edits what a section reads.
   */
  private readonly promptSections: ReadonlyArray<ResolvedPromptSection>;

  constructor(
    private readonly tenantDb: TenantDbService,
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    @Inject(ModelsService)
    private readonly models: RunModelCapability,
    private readonly systemPrompts: SystemPromptsService,
    @Inject(PersonalizationService)
    private readonly personalization: PromptUserResolver,
    @Inject(KnowledgeToolCandidateResolver)
    private readonly knowledgeCandidates: KnowledgeToolCandidateResolverPort,
    @Inject(McpRuntimeService)
    private readonly mcpRuntime: Pick<McpRuntimeService, 'snapshotCandidates'>,
    @Inject(MemoryService)
    private readonly memory: MemorySettingsBindingResolver,
    private readonly attemptStagedContext: AttemptStagedContextService,
    private readonly attemptSkillCatalogs: AttemptSkillCatalogs,
    @Optional()
    @Inject(WorkspaceMcpClients)
    private readonly workspaceMcp?: WorkspaceMcpClients,
  ) {
    this.promptSections = resolvePromptSections({
      webSearch: this.instanceConfig.config.webSearch,
    });
    this.toolPromptRenderer = createToolPromptRenderer({
      configPath: this.instanceConfig.configPath ?? resolveConfigPath(),
      instancePromptFiles: this.instanceConfig.config.tools.promptFiles,
      models: this.instanceConfig.config.models,
      sections: this.promptSections,
    });
  }

  /**
   * Resolve prompt, catalog, context items, and message history for one
   * execution attempt. Runs inside a single tenant transaction.
   *
   * `afterPublication` is false for the trigger's estimate pass and true only
   * for the pass that follows a pre-step checkpoint publication. An attempt
   * binds exactly one receipt, and it must describe the prompt the attempt
   * actually sends — the one rendered after a pre-step checkpoint published
   * (design D5). A pass that published nothing binds it; the pass that follows
   * a publication does. That pass also judges availability against the epoch
   * the publication started, not a record an earlier attempt dispatched.
   */
  async prepareAttemptContext(
    input: ExecuteRunInput,
    attemptId: string,
    workspaceChat: Chat | undefined,
    workspaceRoot: string | undefined,
    workspaceMcpKey: WorkspaceMcpKey | undefined,
    afterPublication: boolean,
    machine: MachineWorkspaceState | undefined,
    continued: ContinueState | undefined,
    projectSelection: ProjectBoundPayload,
  ): Promise<PreparedAttemptContext> {
    return this.tenantDb.runAs(input.userId, (tx) =>
      this.prepareAttemptContextInTransaction(
        tx,
        input,
        attemptId,
        workspaceChat,
        workspaceRoot,
        workspaceMcpKey,
        afterPublication,
        machine,
        continued,
        projectSelection,
      ),
    );
  }

  /** Resolve the complete attempt context, binding its receipt after publication. */
  private async prepareAttemptContextInTransaction(
    tx: Db,
    input: ExecuteRunInput,
    attemptId: string,
    workspaceChat: Chat | undefined,
    workspaceRoot: string | undefined,
    workspaceMcpKey: WorkspaceMcpKey | undefined,
    afterPublication: boolean,
    machine: MachineWorkspaceState | undefined,
    continued: ContinueState | undefined,
    projectSelection: ProjectBoundPayload,
  ): Promise<PreparedAttemptContext> {
    // Resolve owner/model inputs before admission so descriptions and
    // the system prompt share one attempt context. Admission still completes
    // before either surface is rendered.
    const promptInputs = await this.resolveAttemptPrompt(
      tx,
      input,
      attemptId,
      workspaceChat,
      workspaceRoot,
    );

    let catalog: AttemptToolCatalog;

    try {
      catalog = await this.composeAttemptCatalog(
        tx,
        input,
        promptInputs,
        workspaceMcpKey,
      );
    } catch (error) {
      if (error instanceof ToolDescriptionRenderError) {
        throw new ModelContextExecutionError(
          `Tool "${error.toolId}" description rendered empty.`,
        );
      }

      throw error;
    }

    const system = this.renderAttemptSystemPrompt({
      model: promptInputs.model,
      anchor: promptInputs.anchor,
      user: promptInputs.user,
      skills: promptInputs.skillState.baseline,
      admittedToolIds: catalog.admittedIds,
    });

    const prompt: AttemptPromptContext = {
      ...promptInputs,
      systemPrompt: system.text,
    };

    const effectiveContext = this.resolveAttemptEffectiveContext(
      prompt,
      catalog,
    );

    if (afterPublication) {
      await this.persistAttemptPromptReceipt(
        tx,
        input,
        attemptId,
        effectiveContext,
      );
    }

    const built = await this.rebuildContextForChat(
      tx,
      input,
      prompt.systemPrompt,
      continued,
    );

    const staged = await this.attemptStagedContext.deriveAttemptStagedContext({
      tx,
      input,
      prompt,
      effectiveContext: catalog,
      afterPublication,
      digestState: built.toldDigest,
      machine,
      // Every follow-up Run — Continue and Regenerate alike — follows the
      // retry rule and compares against the earlier Run of its own turn
      // (turn-actions D8).
      followUp: input.followUpAction != null,
    });

    // Project told state is reconstructed, never stored: the active epoch's
    // effective history plus the kept parts this request sends after the
    // trigger, the same projection `toldGit` reads. Reply parts the dispatch
    // resets are not read here, so an item the reset drops cannot suppress its
    // replacement. Stored order is never re-sorted; the item, when one is
    // owed, takes its rail rank among this turn's staged items.
    const toldProject = built.toldProject;

    // Only a null selection without active own text needs the durable-history
    // probe, which sees rows a checkpoint absorbed. Prior own text always
    // counts as presence, and a bound selection needs no presence check.
    const projectHistoryPresent =
      projectSelection.project === null && toldProject === undefined
        ? await hasProjectContextHistory(tx, input.chatId, input.userId)
        : false;

    const projectItem = selectProjectSnapshot({
      runId: input.runId,
      selection: projectSelection,
      toldText: toldProject,
      historyPresent: projectHistoryPresent,
    });

    if (projectItem !== undefined) {
      placeRailPart(staged.stagedParts, projectItem);
    }

    const { freeze, told } = prompt.skillState;

    return {
      ...built.context,
      seenInstructionPaths: built.seenInstructionPaths,
      toldGit: built.toldGit,
      historyRows: built.historyRows,
      toolCallIds: built.toolCallIds,
      triggerParts: built.historyRows.find(
        (row) => row.id === input.userMessage.id,
      )?.parts,
      latestCheckpoint: prompt.checkpoint,
      effectiveContext,
      projectSelection,
      model: prompt.model,
      toolCatalog: catalog,
      stagedParts: staged.stagedParts,
      placement: staged.placement,
      removesModelSwitch: staged.removesModelSwitch,

      // A started epoch always carries the told state its baseline sets.
      ...(freeze !== undefined &&
        told !== undefined && {
          // The decision hands back a readonly list; the column holds a
          // mutable array, so the value is copied rather than shared.
          skillCatalogFreeze: { ...freeze, told: [...told] },
        }),
      ...(staged.skillCatalogNoticeTold !== undefined && {
        skillCatalogNoticeTold: staged.skillCatalogNoticeTold,
      }),
      ...(staged.workspaceWrites !== undefined && {
        workspaceWrites: staged.workspaceWrites,
      }),
      untitled: prompt.chat.title === null,
    };
  }

  /**
   * Loads the active checkpoint and the message history after its boundary, up
   * to the run's triggering message, then rebuilds the context with
   * `systemPrompt` — the shared core of the initial per-run context build and
   * the post-publication rebuild.
   *
   * The read is the chat's whole live window, so it also yields the rows the
   * compaction trigger plans on and the instruction files the history already
   * discloses (D7); no caller reads the history twice.
   */
  private async rebuildContextForChat(
    tx: Db,
    input: ExecuteRunInput,
    systemPrompt: string,
    continued: ContinueState | undefined,
  ): Promise<{
    readonly context: ModelRequestContext;
    /** The request's one tool-call id map (D13), the history included. */
    readonly toolCallIds: ToolCallIdMap;
    readonly historyRows: Array<Message>;
    readonly seenInstructionPaths: ReadonlySet<string>;
    readonly toldGit: GitToldState;
    /** The latest own text-bearing Project item in the same epoch. */
    readonly toldProject: string | undefined;
    readonly toldDigest: DigestState;
  }> {
    const messagesRepo = new MessagesRepository(tx);

    const checkpoint = await messagesRepo.findActiveCheckpoint(
      input.chatId,
      input.userId,
      { beforeSeq: input.userMessage.seq },
    );

    const history = await messagesRepo.findEffectiveContextMessages(
      input.chatId,
      input.userId,
      {
        throughSeq: input.userMessage.seq,
        ...(checkpoint !== undefined && { checkpointId: checkpoint.id }),
      },
    );

    // One tool-call id map for the whole request (D13): the history below is
    // built with it, and every part the caller appends after that resolves
    // through the same map.
    const toolCallIds = createToolCallIdMap();

    const trigger = await messagesRepo.findById(
      input.chatId,
      input.userId,
      input.userMessage.id,
    );

    if (trigger !== undefined) history.push(trigger);

    const epoch = checkpoint
      ? { kind: 'checkpoint' as const, checkpointId: checkpoint.id }
      : { kind: 'origin' as const, chatId: input.chatId };

    history.forEach((row, index) => {
      const parts = projectDigestEpochParts(row.parts, epoch);

      if (parts !== row.parts) history[index] = { ...row, parts };
    });

    // The active epoch, in order, with the kept parts of a Continue after it.
    // Both told states read this one projection: the history as rebuilt, which
    // excludes reply parts the dispatch resets.
    const epochParts = [
      ...history.flatMap((message) => message.parts),
      ...(continued?.parts ?? []),
    ];

    return {
      context: buildContext(toStoredMessages(history), {
        systemPrompt,
        // The model this Run executes on decides which earlier reasoning and
        // provider metadata replay (D7).
        modelId: input.client.model,
        toolCallIds,
        ...(checkpoint !== undefined && {
          checkpoint: toContextCheckpoint(checkpoint),
        }),
      }),
      toolCallIds,
      historyRows: history,
      // The kept parts sit above the trigger in the reply, which this read
      // never returns, so their instruction bundles would look unseen and the
      // Continue Run would load and send them a second time (turn-actions D8).
      seenInstructionPaths: new Set(instructionsSeenPaths(epochParts)),
      // The same epoch, in order, with the kept parts of a Continue after it.
      toldGit: gitToldState(epochParts),
      toldProject: projectSnapshotText(epochParts),
      toldDigest: deriveRecencyDigestState(epochParts),
    };
  }

  private async resolveAttemptPrompt(
    tx: Db,
    input: ExecuteRunInput,
    attemptId: string,
    workspaceChat: Chat | undefined,
    workspaceRoot: string | undefined,
  ): Promise<AttemptPromptInputs> {
    const chat = workspaceChat;

    if (!chat) {
      throw new ModelContextExecutionError(
        `Chat ${input.chatId} was deleted before context preparation.`,
      );
    }

    const model = this.models.validateModelSelection(input.client.model);
    const user = await this.personalization.resolvePromptUser(input.userId);

    // Bounded by the triggering turn, like the history cut and the epoch
    // markers: a pre-step checkpoint publishes above the message it was
    // published for, so an unbounded read could name an epoch this request is
    // not in (design D4, D7).
    const checkpoint = await new MessagesRepository(tx).findActiveCheckpoint(
      input.chatId,
      input.userId,
      { beforeSeq: input.userMessage.seq },
    );

    const shareRecentChats = await this.memory.getForOwnerForBinding(
      tx,
      input.userId,
    );

    const instanceTimezone = resolveInstanceTimezone(this.logger);

    const anchor = formatTemporalAnchor(
      checkpoint?.createdAt ?? chat.createdAt,
      instanceTimezone,
    );

    const skillState = this.attemptSkillCatalogs.resolveSkillTurnState({
      run: input,
      chat,
      model,
      attemptId,
      workspaceRoot,
      latestCheckpointId: checkpoint?.id ?? null,
    });

    return {
      shareRecentChats,
      chat,
      model,
      user,
      checkpoint,
      instanceTimezone,
      anchor,
      skillState,
    };
  }

  private renderAttemptSystemPrompt(input: {
    model: SystemModelCatalogEntry;
    anchor: TemporalAnchor;
    user: PromptUserInput | undefined;
    skills: SkillCatalogBaseline | undefined;
    admittedToolIds: ReadonlyArray<string>;
  }): RenderedPrompt {
    const rendered = this.systemPrompts.render({
      model: input.model,
      anchor: input.anchor,
      user: input.user,
      ...(input.skills !== undefined && { skills: input.skills }),
      sections: this.promptSections,
      admittedToolIds: input.admittedToolIds,
    });

    if (rendered.text.trim().length === 0) {
      throw new ModelContextExecutionError('System prompt rendered empty.');
    }

    return rendered;
  }

  private async composeAttemptCatalog(
    tx: Db,
    input: ExecuteRunInput,
    prompt: AttemptPromptInputs,
    workspaceMcpKey: WorkspaceMcpKey | undefined,
  ): Promise<AttemptToolCatalog> {
    const allowedToolRules = this.instanceConfig.config.tools.allowed;

    const callTimeoutSeconds =
      this.instanceConfig.config.tools.callTimeoutSeconds;

    const codeOwnedCandidates = await this.knowledgeCandidates.resolve({
      tx,
      ownerUserId: input.userId,
      allowedToolRules,
    });

    const operatorCandidates = this.mcpRuntime.snapshotCandidates();

    const dynamicCandidates =
      workspaceMcpKey !== undefined && this.workspaceMcp !== undefined
        ? this.workspaceMcp.snapshotCandidates(
            workspaceMcpKey,
            operatorCandidates,
          )
        : operatorCandidates;

    return composeAttemptToolCatalog({
      allowedToolRules,
      callTimeoutSeconds,
      codeOwnedCandidates,
      dynamicCandidates,
      descriptionRenderer: ({ id, description, source, admittedToolIds }) => {
        if (source.type !== 'code_owned' || !isToolPromptId(id)) {
          return description;
        }

        const rendered = this.toolPromptRenderer.render({
          toolId: id,
          model: prompt.model,
          anchor: prompt.anchor,
          user: prompt.user,
          admittedToolIds,
        });

        return rendered.text;
      },
    });
  }

  private resolveAttemptEffectiveContext(
    prompt: AttemptPromptContext,
    catalog: AttemptToolCatalog,
  ): SystemPromptReceiptInput {
    return finalizeEffectiveContext({
      model: prompt.model,
      systemPrompt: prompt.systemPrompt,
      catalog,
    });
  }

  async persistAttemptPromptReceipt(
    tx: Db,
    input: ExecuteRunInput,
    attemptId: string,
    receipt: SystemPromptReceiptInput,
  ): Promise<void> {
    // Keep the receipt publication behind the same owner/active-attempt fence
    // as every other attempt-owned write. Reassigning the identical UUID is a
    // deliberate no-op update that still makes a stale attempt return no row.
    const bound = await new RunsRepository(tx).updateForAttempt(
      input.runId,
      input.userId,
      attemptId,
      { activeAttemptId: attemptId },
    );

    if (!bound) {
      throw new ModelContextExecutionError(
        `Run ${input.runId} was reclaimed before receipt publication.`,
      );
    }

    await new SystemPromptReceiptsRepository(tx).create({
      ownerUserId: input.userId,
      runId: input.runId,
      attemptId,
      source: receipt.source,
      systemPrompt: receipt.systemPrompt,
      promptHash: receipt.promptHash,
    });
  }
}
