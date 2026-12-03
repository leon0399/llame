import { Inject, Injectable } from '@nestjs/common';
import {
  countedContextTokens,
  estimateContinuationTokens,
  estimateModelRequestTokens,
  mediaOverflowCompacts,
  planCompactionCheckpoint,
  requestFitsContextWindow,
  resolveCompactionThreshold,
  toStoredMessages,
  type CompactionPlan,
} from '../../compaction/compaction';
import { ContextIncompatibleError } from '../model-context-errors';
import { RunsRepository } from '../runs-repository';
import {
  projectStoredReplyParts,
  type MessagePart,
  type ModelRequestContext,
} from '../../chats/context-builder';
import { type Message } from '../../db/schema';
import { loadMediaSizing, type MediaSizing } from '../../media/epoch-admission';
import { continuedMediaKey } from '../../media/retained-media';
import { automaticBoundaryThresholdReached } from '../../compaction/automatic-boundary-trigger';
import { mediaAdmissionContext } from './media-admission-context';
import { isContextItemPart } from '../../chats/context-item';
import { promptImportMarkerCount } from '../../chats/prompt-imports-item';
import {
  fileMediaIds,
  type RunMediaResolver,
} from '../../media/media-descriptors';
import { TenantDbService } from '../../db/tenant-db.service';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import type {
  ExecuteRunInput,
  InstanceConfigWithIdentity,
  PreparedExecutionContext,
} from '../run-execution.service';

type CompactionTriggerInput = {
  run: ExecuteRunInput;
  prepared: PreparedExecutionContext;
  stagedParts: ReadonlyArray<MessagePart>;
  historyRows: ReadonlyArray<Message>;
  /** The kept steps a Continue request adds after the trigger (D5). */
  keptMessages: ReadonlyArray<ModelRequestContext['messages'][number]>;
  /** The media references those kept steps add, counted from `keptMessages`. */
  keptRefCount: number;
  boundarySeq: number;
  compactionDisabledAtStart: boolean;
  /** The prepared request's media sizing for the attempt model (vision-media D6). */
  media: MediaSizing | undefined;
};

/**
 * How many media references the triggering message's own parts carry: its
 * owner `file` parts and the marker of each import entry that keeps bytes or a
 * stored locator. They are the request's references before the kept steps.
 */
function triggerRefCount(parts: ReadonlyArray<unknown>): number {
  const imports = parts.reduce<number>(
    (count, part) =>
      isContextItemPart(part) ? count + promptImportMarkerCount(part) : count,
    0,
  );

  return fileMediaIds(parts).length + imports;
}

/**
 * The text of an attempt's staged items, which the compaction trigger's
 * estimate adds to the stored rows: the trigger row does not carry them until
 * the dispatch transaction stores them.
 */
function stagedContextTexts(
  stagedParts: ReadonlyArray<MessagePart>,
): Array<{ type: 'text'; text: string }> {
  return stagedParts.flatMap((part) => {
    if (!isContextItemPart(part)) return [];
    const text = part.data.text;

    if (text === undefined || text.length === 0) return [];

    return [{ type: 'text' as const, text }];
  });
}

/**
 * Decides whether a Run's next request needs a compaction first: it measures
 * the context the request would send against the model's threshold.
 */
@Injectable()
export class CompactionTrigger {
  constructor(
    private readonly tenantDb: TenantDbService,
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
  ) {}

  /**
   * Window precedence is fixed; empty ranges are no-ops unless the request
   * does not fit. A fitting request whose epoch media window overflowed with a
   * stored image or PDF in an earlier row counts as reaching the threshold
   * (vision-media D6, pdf-media D5): compaction can absorb those rows and start
   * a new epoch.
   */
  async evaluateCompactionTrigger(input: CompactionTriggerInput): Promise<
    | {
        readonly variant: 'threshold' | 'window';
        readonly plan: CompactionPlan;
      }
    | undefined
  > {
    const plan = planCompactionCheckpoint({
      rows: toStoredMessages(input.historyRows),
      boundarySeq: input.boundarySeq,
      triggeringUserSeq: input.run.userMessage.seq,
    });

    const fits = requestFitsContextWindow({
      system: input.prepared.system,
      messages: input.prepared.messages,
      toolDeclarations: input.prepared.toolDeclarations,
      contextWindowTokens: input.run.client.contextWindowTokens,
      reservedOutputTokens: this.instanceConfig.config.runs.maxOutputTokens,
      media: input.media,
    });

    if (!fits) {
      if (plan === null) {
        throw new ContextIncompatibleError(
          'The complete request exceeds the target model context window and no committed turn is left to summarize.',
        );
      }

      return { variant: 'window', plan };
    }

    if (input.compactionDisabledAtStart) return undefined;

    // The stored triggering row: its prompt-imports item, appended after the
    // Run was queued, carries references the queued parts do not.
    const triggerParts =
      input.historyRows.find((row) => row.seq === input.run.userMessage.seq)
        ?.parts ?? input.run.userMessage.parts;

    if (
      plan !== null &&
      input.media !== undefined &&
      mediaOverflowCompacts(
        input.media,
        triggerRefCount(triggerParts),
        input.keptRefCount,
      )
    ) {
      return { variant: 'threshold', plan };
    }

    const measured = await this.measureAttemptContextTokens(input);

    if (
      measured <
      resolveCompactionThreshold({
        explicitThresholdTokens: input.run.client.compactionThresholdTokens,
        contextWindowTokens: input.run.client.contextWindowTokens,
      })
    ) {
      return undefined;
    }

    return plan === null ? undefined : { variant: 'threshold', plan };
  }

  /**
   * D4's measured size: the previous completed turn's persisted final-request
   * context size plus the estimate of what this request adds after it. With no
   * countable reply the whole request is estimated instead — the same
   * provider-neutral preflight admission uses.
   */
  private async measureAttemptContextTokens(
    input: CompactionTriggerInput,
  ): Promise<number> {
    const previousCompleted = await this.tenantDb.runAs(
      input.run.userId,
      (tx) =>
        new RunsRepository(tx).findCompletedReplyRunBefore(
          input.run.chatId,
          input.run.userId,
          { beforeSeq: input.run.userMessage.seq },
        ),
    );

    const counted = countedContextTokens({
      previousCompleted: previousCompleted && {
        messageId: previousCompleted.run.messageId,
        triggeringUserSeq: previousCompleted.triggeringUserSeq,
      },
      rows: input.historyRows,
      boundarySeq: input.boundarySeq,
    });

    if (counted === undefined) {
      return estimateModelRequestTokens({
        system: input.prepared.system,
        messages: input.prepared.messages,
        toolDeclarations: input.prepared.toolDeclarations,
        media: input.media,
      });
    }

    return (
      counted.contextTokens +
      estimateContinuationTokens({
        rows: toStoredMessages(
          input.historyRows.filter((row) => row.seq > counted.replySeq),
        ),
        railText: stagedContextTexts(input.stagedParts)
          .map((part) => part.text)
          .join(''),
        modelId: input.run.client.model,
        media: input.media,
        keptRefCount: input.keptRefCount,
      }) +
      // The kept steps are not history rows, so the continuation estimate
      // cannot see them: a Continue Run measures them here, or its threshold
      // would ignore everything it resumes (turn-actions D5). A Run that keeps
      // nothing adds nothing.
      (input.keptMessages.length === 0
        ? 0
        : estimateModelRequestTokens({
            system: '',
            messages: [...input.keptMessages],
            toolDeclarations: [],
            media: input.media,
          }))
    );
  }

  async automaticCompactionDueAtBoundary(input: {
    hasBoundary: boolean;
    replyParts: ReadonlyArray<MessagePart>;
    latestRequestContextTokens: number | undefined;
    requestMessages: PreparedExecutionContext['messages'];
    system: string;
    toolDeclarations: PreparedExecutionContext['toolDeclarations'];
    thresholdTokens: number;
    client: ExecuteRunInput['client'];
    media: RunMediaResolver;
  }): Promise<boolean> {
    if (!input.hasBoundary) return false;

    const projected = projectStoredReplyParts(input.replyParts, {
      privateParts: true,
      mediaKey: continuedMediaKey,
    });

    const mediaContext = mediaAdmissionContext(
      input.client,
      this.instanceConfig,
    );

    const sizingMedia: RunMediaResolver = {
      ...input.media,
      retainedMedia: new Map([
        ...input.media.retainedMedia,
        ...projected.retainedMedia,
      ]),
    };

    const stepToolResultMedia = await loadMediaSizing(
      projected.messages,
      sizingMedia,
      mediaContext,
    );

    const nextRequestMedia =
      input.latestRequestContextTokens === undefined
        ? await loadMediaSizing(
            [...input.requestMessages, ...projected.messages],
            sizingMedia,
            mediaContext,
          )
        : undefined;

    return automaticBoundaryThresholdReached({
      latestRequestContextTokens: input.latestRequestContextTokens,
      system: input.system,
      requestMessages: input.requestMessages,
      stepToolResults: projected.messages,
      toolDeclarations: input.toolDeclarations,
      stepToolResultMedia,
      nextRequestMedia,
      thresholdTokens: input.thresholdTokens,
    });
  }
}
