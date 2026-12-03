import { Inject, Injectable, Logger } from '@nestjs/common';

import { ChatsRepository } from '../../chats/chats-repository';
import { partsToText } from '../../chats/context-builder';
import {
  emitCompletedTurnTelemetryLog,
  turnTelemetryLogger,
} from '../../chats/turn-telemetry';
import { TenantDbService } from '../../db/tenant-db.service';
import type { Message } from '../../db/schema';
import { fileAttachmentLines } from '../../media/media-descriptors';
import { SearchIndexService } from '../../search/search-index.service';
import {
  SearchEmbedDispatchService,
  type ChatEmbedDispatcher,
} from '../../search/search-embed-dispatch.service';
import {
  SearchReindexDispatchService,
  type ChatReindexDispatcher,
} from '../../search/search-reindex-dispatch.service';
import { TitleService, type TitleCapability } from '../../titles/title.service';
import type { AssistantTurnTelemetry } from '../run-reply-finalizer';
import type { RunUserMessage } from '../run-execution.service';

/** The search capability needed after an assistant turn commits. */
export type ChatSearchIndexer = Pick<SearchIndexService, 'reindexChat'>;

/**
 * Best-effort work after a Run commits its assistant turn: the activity touch,
 * the inline reindex, turn telemetry, and titling. None of it shares the
 * terminal transaction, and a failure here never fails the Run.
 */
@Injectable()
export class PostTurnWork {
  private readonly logger = new Logger(PostTurnWork.name);

  constructor(
    private readonly tenantDb: TenantDbService,
    @Inject(TitleService)
    private readonly titles: TitleCapability,
    @Inject(SearchIndexService)
    private readonly searchIndex: ChatSearchIndexer,
    @Inject(SearchReindexDispatchService)
    private readonly reindexDispatch: ChatReindexDispatcher,
    @Inject(SearchEmbedDispatchService)
    private readonly embedDispatch: ChatEmbedDispatcher,
  ) {}

  /**
   * Bump the chat's activity time so an in-place assistant-reply update
   * (which leaves messages.created_at unchanged) still moves the search
   * staleness high-water mark — the reindex sweep's backstop for a lost
   * enqueue — and so the chat list reflects the latest turn. Its own
   * single-row transaction, called BEFORE the reindex rather than in the
   * terminal one: the terminal transaction takes the chat row only after the
   * Run row, for queue promotion (run-steering D5), and this touch stays
   * separate for reindex ordering. A touch landing after the reindex would leave every
   * completed turn looking stale (`indexed_at < updated_at`) and re-enqueue
   * it for nothing.
   */
  private async touchChatActivity(
    chatId: string,
    userId: string,
  ): Promise<void> {
    try {
      await this.tenantDb.runAs(userId, (tx) =>
        new ChatsRepository(tx).touch(chatId, userId),
      );
    } catch (error) {
      this.logger.error(
        `Failed to bump activity time for chat ${chatId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * Tier-1 synchronous lexical index: rebuild inline on the worker path
   * (already post-model-call, so a rebuild is cheap) so the finished turn is
   * searchable at once. Post-commit + best-effort: a chunker failure must
   * never fail the run — on error fall back to the async reindex queue (a
   * producer of the general per-chat reindex job).
   */
  private async reindexAfterTurn(
    chatId: string,
    userId: string,
  ): Promise<void> {
    try {
      await this.searchIndex.reindexChat(chatId, userId);
      // chat-search-embeddings design D5: the inline Tier-1 rebuild is one of
      // the three enqueue sites embed work must fire from — the reindex
      // worker only runs on the fallback/fork/sweep paths below, so an
      // ordinary turn would otherwise produce no embedding work until a
      // sweep noticed. Best-effort + off-by-default; see the dispatch
      // service's own contract.
      void this.embedDispatch.enqueueChatEmbed(chatId, userId);
    } catch (error) {
      this.logger.error(
        `Inline reindex failed for chat ${chatId}; falling back to async`,
        error instanceof Error ? error.stack : String(error),
      );
      void this.reindexDispatch.enqueueChatReindex(chatId, userId);
    }
  }

  /**
   * Work that must NOT share the terminal transaction: it is best-effort, and
   * a failure here must not roll back the committed turn. No-op when nothing
   * was persisted (dual-fire, or the chat vanished mid-stream).
   */
  async afterAssistantTurn(
    assistantMessage: Message | undefined,
    userId: string,
    telemetry?: AssistantTurnTelemetry,
  ): Promise<void> {
    if (!assistantMessage) {
      return;
    }

    await this.touchChatActivity(assistantMessage.chatId, userId);
    await this.reindexAfterTurn(assistantMessage.chatId, userId);

    if (!telemetry || !assistantMessage.inReplyTo) {
      return;
    }

    emitCompletedTurnTelemetryLog(turnTelemetryLogger, {
      chatId: assistantMessage.chatId,
      messageId: assistantMessage.id,
      inReplyTo: assistantMessage.inReplyTo,
      telemetry,
      onError: (error) => {
        this.logger.error(
          `Failed to emit assistant turn telemetry for chat ${assistantMessage.chatId}`,
          error instanceof Error ? error.stack : String(error),
        );
      },
    });
  }

  /**
   * Post-turn work (#78 titling) runs after the terminal result is known, and
   * only for a turn that committed something to title.
   *
   * Titling is awaited only to keep it inside the job's lifetime — the client's
   * stream already ended at `run.completed`, so a title landing here is observed
   * by a later refetch, not this turn's (#261 comment thread; #78's "before
   * stream completion" wording predates the queue split). Failures are swallowed
   * by TitleService. Compaction no longer runs here: the checkpoint publishes
   * before the Run's first model step (design D4/D5).
   */
  async postCompletedRunWork(input: {
    chatId: string;
    userId: string;
    untitled: boolean;
    userMessage: RunUserMessage;
  }): Promise<void> {
    if (input.untitled) {
      await this.titles.maybeGenerateTitle({
        chatId: input.chatId,
        userId: input.userId,
        userText: titleInputText(input.userMessage),
      });
    }
  }
}

/**
 * The titled turn's text followed by one line per file part (vision-media D9,
 * pdf-media D8), so an image- or PDF-only message can still be titled.
 * Titling bounds the result like any other title input.
 */
function titleInputText(userMessage: RunUserMessage): string {
  return [
    partsToText(userMessage.parts).trim(),
    ...fileAttachmentLines(userMessage.parts),
  ]
    .join('\n')
    .trim();
}
