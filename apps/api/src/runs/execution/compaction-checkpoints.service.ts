import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  RecencyDigestService,
  type RecencyDigestResolution,
  type RecencyDigestResolver,
} from '../../chats/recency-digest.service';
import { TenantDbService, type Db } from '../../db/tenant-db.service';
import { type CompactionSummary } from '../../compaction/compaction.service';
import {
  ChatsRepository,
  MessagesRepository,
} from '../../chats/chats-repository';
import { createCompactionCheckpointPart } from '../../chats/context-item-producers';
import {
  createRecencyDigestItem,
  deriveRecencyDigestState,
  readDigestPayload,
  recencyDigestBaselineBody,
} from '../../chats/recency-digest-item';
import { projectDigestEpochParts } from '../../chats/recency-digest-replay';
import { WorkspaceBindingRepository } from '../../chats/workspace-binding.repository';
import { type SystemModelCatalogEntry } from '../../models/model-catalog';
import { type QuotaRequestState } from '../quota-wake-projection';
import { RunsRepository } from '../runs-repository';
import { ModelContextExecutionError } from '../model-context-errors';
import { type Chat } from '../../db/schema';
import {
  MemoryService,
  type MemorySettingsBindingResolver,
  type ResolvedMemorySettings,
} from '../../memory/memory.service';
import { AttemptSkillCatalogs } from './attempt-skill-catalogs.service';
import { RunSettlement } from './run-settlement.service';
import type { ExecuteRunInput } from '../run-execution.service';

/**
 * Publishes a compaction checkpoint: the summary context item, its digest
 * companion, and the epoch re-bake that follows it, for a compaction Run, a
 * pre-step compaction, and a boundary compaction alike.
 */
@Injectable()
export class CompactionCheckpoints {
  private readonly logger = new Logger(CompactionCheckpoints.name);

  constructor(
    private readonly tenantDb: TenantDbService,
    @Inject(MemoryService)
    private readonly memory: MemorySettingsBindingResolver,
    @Inject(RecencyDigestService)
    private readonly recencyDigest: RecencyDigestResolver,
    private readonly attemptSkillCatalogs: AttemptSkillCatalogs,
    private readonly runSettlement: RunSettlement,
  ) {}

  async resolveCompactionDigest(input: {
    userId: string;
    chatId: string;
  }): Promise<RecencyDigestResolution | null> {
    const enabled = await this.tenantDb.runAs(input.userId, (tx) =>
      this.memory.getForOwnerForBinding(tx, input.userId),
    );

    if (!enabled.shareRecentChats) return null;

    try {
      return await this.recencyDigest.resolveCandidate(
        input.userId,
        input.chatId,
      );
    } catch {
      this.logger.error('recency_digest_resolution_failed');

      return null;
    }
  }

  async publishCompactionCheckpoint(
    tx: Db,
    input: {
      runId: string;
      chatId: string;
      userId: string;
      summary: CompactionSummary;
      focus: string | null;
    },
    digestCandidate: RecencyDigestResolution | null,
  ): Promise<void> {
    const summary = input.summary;
    const messages = new MessagesRepository(tx);
    const chats = new ChatsRepository(tx);

    if (
      (await messages.findCheckpointByBoundary(
        input.chatId,
        input.userId,
        summary.uptoSeq,
      )) !== undefined
    ) {
      return;
    }

    await chats.touch(input.chatId, input.userId);
    const sharing = await this.memory.getForOwnerForBinding(tx, input.userId);

    const checkpoint = await messages.createCheckpoint({
      chatId: input.chatId,
      absorbedThroughSeq: summary.uptoSeq,
      part: createCompactionCheckpointPart(summary.summary, input.focus),
      usage: summary.usage,
    });

    await this.publishCheckpointDigestCompanion(tx, {
      runId: input.runId,
      chatId: input.chatId,
      userId: input.userId,
      checkpointId: checkpoint.id,
      throughSeq: summary.uptoSeq,
      enabled: sharing.shareRecentChats,
      candidate: digestCandidate,
    });

    await this.resetWorkspaceCheckpointEpoch({
      tx,
      chatId: input.chatId,
      userId: input.userId,
      checkpointId: checkpoint.id,
    });
  }

  private async publishCheckpointDigestCompanion(
    tx: Db,
    input: {
      runId: string;
      chatId: string;
      userId: string;
      checkpointId: string;
      throughSeq: number;
      enabled: boolean;
      candidate: RecencyDigestResolution | null;
    },
  ): Promise<void> {
    const messages = new MessagesRepository(tx);

    const previousCheckpoint = await messages.findActiveCheckpoint(
      input.chatId,
      input.userId,
      { beforeSeq: input.throughSeq },
    );

    const effective = await messages.findEffectiveContextMessages(
      input.chatId,
      input.userId,
      {
        throughSeq: input.throughSeq,
        ...(previousCheckpoint !== undefined && {
          checkpointId: previousCheckpoint.id,
        }),
      },
    );

    const state = deriveRecencyDigestState(
      projectDigestEpochParts(
        effective.flatMap(({ parts }) => parts),
        previousCheckpoint
          ? { kind: 'checkpoint', checkpointId: previousCheckpoint.id }
          : { kind: 'origin', chatId: input.chatId },
      ),
    );

    const oldBaseline = state.baseline;

    const oldPayload =
      oldBaseline === undefined ? undefined : readDigestPayload(oldBaseline);

    const carried =
      oldPayload?.kind === 'baseline' && oldBaseline !== undefined
        ? {
            announced: oldPayload.announced,
            body: recencyDigestBaselineBody(oldBaseline),
          }
        : undefined;

    const fresh =
      input.enabled && input.candidate !== null
        ? {
            announced: input.candidate.announced,
            body: this.recencyDigest.renderBaseline(input.candidate),
          }
        : undefined;

    const snapshot = fresh ?? carried;

    if (snapshot === undefined) return;

    await messages.create({
      chatId: input.chatId,
      role: 'user',
      senderUserId: null,
      parts: [
        createRecencyDigestItem({
          runId: input.runId,
          payload: {
            version: 1,
            kind: 'baseline',
            announced: snapshot.announced,
            association: {
              kind: 'checkpoint',
              checkpointId: input.checkpointId,
            },
          },
          body: snapshot.body,
        }),
      ],
      attachments: [],
    });
  }

  private async resetWorkspaceCheckpointEpoch(input: {
    tx: Db;
    chatId: string;
    userId: string;
    checkpointId: string;
  }): Promise<void> {
    await new WorkspaceBindingRepository(input.tx).setTold({
      chatId: input.chatId,
      ownerUserId: input.userId,
      told: null,
      toldFrom: input.checkpointId,
      clearDetachReason: false,
    });
  }

  async publishCheckpointInTransaction(
    tx: Db,
    input: {
      run: ExecuteRunInput;
      attemptId: string;
      summary: CompactionSummary;
      focus?: string | null;
      model: SystemModelCatalogEntry;
      workspaceRoot: string | undefined;
      digestCandidate: RecencyDigestResolution | null;
      quotaRequest?: QuotaRequestState;
    },
  ): Promise<string> {
    // Keep the write fence first: delivery takes the Run lock before the Chat
    // lock, so reversing this order can deadlock against a concurrent delivery.
    const fenced = await new RunsRepository(tx).updateForAttempt(
      input.run.runId,
      input.run.userId,
      input.attemptId,
      { activeAttemptId: input.attemptId },
    );

    if (!fenced) {
      throw new ModelContextExecutionError(
        `Run ${input.run.runId} was reclaimed before checkpoint publication.`,
      );
    }

    await this.runSettlement.appendQuotaRecovered(
      tx,
      input.run.runId,
      input.quotaRequest,
    );

    const messagesRepo = new MessagesRepository(tx);
    const chatsRepo = new ChatsRepository(tx);
    const chat = await chatsRepo.touch(input.run.chatId, input.run.userId);

    // The digest binding follows the Chat lock to preserve the chats-before-memory order.
    const shareRecentChats = await this.memory.getForOwnerForBinding(
      tx,
      input.run.userId,
    );

    // This boundary read decides which publisher won the same-boundary race.
    const existing = await messagesRepo.findCheckpointByBoundary(
      input.run.chatId,
      input.run.userId,
      input.summary.uptoSeq,
    );

    if (existing !== undefined) return existing.id;

    const checkpoint = await messagesRepo.createCheckpoint({
      chatId: input.run.chatId,
      absorbedThroughSeq: input.summary.uptoSeq,
      part: createCompactionCheckpointPart(
        input.summary.summary,
        input.focus ?? null,
      ),
      usage: input.summary.usage,
    });

    await this.rebakeCheckpointEpoch({
      tx,
      run: input.run,
      chat,
      checkpointId: checkpoint.id,
      throughSeq: input.summary.uptoSeq,
      model: input.model,
      attemptId: input.attemptId,
      workspaceRoot: input.workspaceRoot,
      shareRecentChats,
      digestCandidate: input.digestCandidate,
    });

    return checkpoint.id;
  }

  /** Re-bake skill, Workspace, and rail snapshot state for a new checkpoint. */
  private async rebakeCheckpointEpoch(input: {
    tx: Db;
    run: ExecuteRunInput;
    chat: Chat | undefined;
    checkpointId: string;
    throughSeq: number;
    model: SystemModelCatalogEntry;
    attemptId: string;
    workspaceRoot: string | undefined;
    shareRecentChats: ResolvedMemorySettings;
    digestCandidate: RecencyDigestResolution | null;
  }): Promise<void> {
    const chatsRepo = new ChatsRepository(input.tx);

    const skillState =
      input.chat === undefined
        ? undefined
        : this.attemptSkillCatalogs.resolveSkillTurnState({
            run: input.run,
            chat: input.chat,
            model: input.model,
            attemptId: input.attemptId,
            workspaceRoot: input.workspaceRoot,
            latestCheckpointId: input.checkpointId,
          });

    await this.publishCheckpointDigestCompanion(input.tx, {
      runId: input.run.runId,
      chatId: input.run.chatId,
      userId: input.run.userId,
      checkpointId: input.checkpointId,
      throughSeq: input.throughSeq,
      enabled: input.shareRecentChats.shareRecentChats,
      candidate: input.digestCandidate,
    });

    if (skillState?.freeze !== undefined) {
      await chatsRepo.setSkillCatalogBaseline({
        chatId: input.run.chatId,
        ownerUserId: input.run.userId,
        baseline: skillState.freeze.baseline,
        rebakedFrom: input.checkpointId,
      });
    }

    if (skillState?.told !== undefined) {
      await chatsRepo.updateSkillCatalogTold(
        input.run.chatId,
        input.run.userId,
        [...skillState.told],
      );
    }

    if (input.chat !== undefined) {
      await this.resetWorkspaceCheckpointEpoch({
        tx: input.tx,
        chatId: input.run.chatId,
        userId: input.run.userId,
        checkpointId: input.checkpointId,
      });
    }
  }

  /** Publish a checkpoint and its epoch state in one transaction before dispatch. */
  async publishPreStepCompaction(input: {
    run: ExecuteRunInput;
    attemptId: string;
    summary: CompactionSummary;
    model: SystemModelCatalogEntry;
    workspaceRoot: string | undefined;
    quotaRequest?: QuotaRequestState;
  }): Promise<void> {
    const digestCandidate = await this.resolveCompactionDigest({
      userId: input.run.userId,
      chatId: input.run.chatId,
    });

    await this.tenantDb.runAs(input.run.userId, (tx) =>
      this.publishCheckpointInTransaction(tx, { ...input, digestCandidate }),
    );
  }
}
