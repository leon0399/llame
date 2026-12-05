/**
 * Run-event → AG-UI stream bridge (#50, SPEC §9.4/§9.5).
 *
 * In worker mode the API request thread no longer holds the model stream — the
 * worker executes the run and persists run_events; this bridge replays those
 * events to the HTTP client as AG-UI events over SSE. The translator
 * (`stream-bridge/run-event-translator.ts`) decides the ordered parts of the
 * reply as `UiChunk`s, and `ag-ui-events.ts` writes each one in the wire
 * format. A client disconnect stops only the bridge; the run keeps executing —
 * that is the durability win.
 */

import { Injectable } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';

import { TenantDbService } from '../db/tenant-db.service';
import { createAgUiEncoder } from './stream-bridge/ag-ui-events';
import {
  type RunEventLike,
  type UiChunk,
} from './stream-bridge/run-event-chunks';
import { RunEventsRepository, RunsRepository } from './runs-repository';
import { isTerminalRunStatus } from './run-status';
import { RunEventTranslatorImpl } from './stream-bridge/run-event-translator';

/**
 * Stateful translator: run events in, UI chunks out. Emits the stream prelude
 * at most once (the bridge calls it before the first poll; event handlers also
 * call it so a late subscribe still gets `start`) and closes
 * text/reasoning/stream on the terminal events. Reasoning ("thinking") deltas
 * render as their own part, mutually exclusive with text — opening one closes
 * the other, so the UI renders ordered parts (reasoning → text → reasoning → …)
 * rather than merging the two. A `reasoning.delta`'s adapter part id decides
 * boundaries exactly as it does at persist time (design D8: two defined ids
 * that differ start a new part; an absent id never does; an intervening
 * text/tool part always does), so the live stream, a reconnect replay, and the
 * persisted transcript show the same parts. Tool events become `dynamic-tool`
 * UI parts (tool.call → tool-input-available, tool.result →
 * tool-output-available), correlated by toolCallId. A tool part closes the
 * open text part first, so the UI renders ordered parts (text → tool → text)
 * rather than merging text across the tool boundary. Pure state machine —
 * trivially unit-testable.
 */
export type RunEventTranslator = {
  translate(event: RunEventLike): Array<UiChunk>;
  /**
   * Emit the stream `start` chunk at most once. The bridge calls this before
   * its first poll so the client learns the Run id at acceptance.
   */
  prelude(): Array<UiChunk>;
  /** True once a terminal run event has been translated. */
  finished(): boolean;
};

export function createRunEventTranslator(
  messageId: string,
): RunEventTranslator {
  return new RunEventTranslatorImpl(messageId);
}

const POLL_MS = 200;
const QUOTA_POLL_MS = 2000;

/**
 * How long a connection may stay silent before the bridge writes an SSE
 * comment to hold it open. A Run between model requests — thinking, waiting on
 * a long tool call — emits no event for minutes, and a reverse proxy's read
 * timeout would otherwise end a stream whose Run is still executing.
 */
const KEEPALIVE_MS = 15 * 1000;

type UiMessageStreamInput = {
  /** The Chat the Run belongs to: the AG-UI thread of the stream. */
  chatId: string;
  runId: string;
  userId: string;
  /**
   * Replay only the events after this sequence: a resume passes the latest
   * `run.delivered` of the Run, so it streams the current segment (D9).
   */
  afterSequence?: number;
  abortSignal?: AbortSignal;
};

@Injectable()
export class RunStreamBridgeService {
  constructor(private readonly tenantDb: TenantDbService) {}

  /**
   * Build the SSE Response for a freshly enqueued run. Polls run_events by
   * cursor until the run is terminal, translating to AG-UI events. The reply's
   * message id is the run id — a client-side surrogate; reloads read real
   * message ids from history.
   *
   * The stream has no wall-clock bound: it ends when the run reaches a terminal
   * event, when the client goes away, or when the run row is already terminal.
   * A Run may legitimately take as long as it likes (durable-runs has no
   * default limit), so cutting the connection mid-run would turn a normal
   * long turn into a client-visible failure.
   */
  createUiMessageStreamResponse(input: UiMessageStreamInput): Response {
    const translator = createRunEventTranslator(input.runId);

    const stream = new ReadableStream<string>({
      start: async (controller) => {
        try {
          await this.pumpUiMessageEvents({
            controller,
            input,
            translator,
          });
        } catch (error) {
          controller.error(error);
        }
      },
    });

    return new Response(stream.pipeThrough(new TextEncoderStream()), {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      },
    });
  }

  /** Fetches events past `cursor`, translates each, and emits its UI chunks. */
  private async drainAndTranslate(options: {
    runId: string;
    userId: string;
    cursor: number;
    translator: RunEventTranslator;
    emit: (chunk: UiChunk) => void;
  }): Promise<{ cursor: number; count: number }> {
    const { runId, userId, cursor, translator, emit } = options;

    const events = await this.tenantDb.runAs(userId, (tx) =>
      new RunEventsRepository(tx).listByRunId(runId, userId, {
        afterSequence: cursor,
      }),
    );

    let nextCursor = cursor;

    for (const event of events) {
      nextCursor = event.sequence;

      for (const chunk of translator.translate(event)) {
        emit(chunk);
      }

      // A segment ends at its delivery: the events after it belong to the
      // next segment's stream, which a resume replays.
      if (translator.finished()) break;
    }

    return { cursor: nextCursor, count: events.length };
  }

  /**
   * The event-poll loop backing `createUiMessageStreamResponse`, split out so
   * the caller's try/catch isn't itself one more nesting level around every
   * branch below.
   */
  private async pumpUiMessageEvents(options: {
    controller: ReadableStreamDefaultController<string>;
    input: UiMessageStreamInput;
    translator: RunEventTranslator;
  }): Promise<void> {
    const { controller, input, translator } = options;
    let cursor = input.afterSequence ?? 0;
    let lastWriteAt = Date.now();

    const encoder = createAgUiEncoder({
      threadId: input.chatId,
      runId: input.runId,
    });

    const emit = (chunk: UiChunk) => {
      lastWriteAt = Date.now();

      for (const event of encoder.encode(chunk)) {
        controller.enqueue(`data: ${JSON.stringify(event)}\n\n`);
      }
    };

    // Acknowledge acceptance before any poll so the client has the Run id
    // (and the response headers flush) while the Run may still be queued.
    for (const chunk of translator.prelude()) {
      emit(chunk);
    }

    for (;;) {
      if (input.abortSignal?.aborted) {
        controller.close();

        return;
      }

      const drained = await this.drainAndTranslate({
        runId: input.runId,
        userId: input.userId,
        cursor,
        translator,
        emit,
      });

      cursor = drained.cursor;

      if (translator.finished()) {
        break;
      }

      if (input.abortSignal?.aborted) {
        // Client is gone — stop bridging. The run keeps executing.
        controller.close();

        return;
      }

      let pollMilliseconds = POLL_MS;

      // Defensive: if the run row reached terminal without a terminal
      // event (or was deleted), close instead of spinning. The terminal event
      // commits with the status, so it can land between this pass's drain and
      // the row read: drain once more before closing without it.
      if (drained.count === 0) {
        const run = await this.tenantDb.runAs(input.userId, (tx) =>
          new RunsRepository(tx).findById(input.runId, input.userId),
        );

        if (!run || isTerminalRunStatus(run.status)) {
          await this.drainAndTranslate({
            runId: input.runId,
            userId: input.userId,
            cursor,
            translator,
            emit,
          });
          break;
        }

        if (run.status === 'awaiting_quota') pollMilliseconds = QUOTA_POLL_MS;
      }

      // Hold a quiet connection open: the Run is still executing, and an
      // intermediary that sees no bytes for long enough will close the stream
      // under the client. An SSE comment carries no event, so no chunk parser
      // sees it.
      if (Date.now() - lastWriteAt >= KEEPALIVE_MS) {
        lastWriteAt = Date.now();
        controller.enqueue(': keepalive\n\n');
      }

      // Floor delay on EVERY non-terminal pass — an actively streaming
      // run yields events on each poll, and without the floor this loop
      // re-queries the DB back-to-back for the whole stream.
      await delay(pollMilliseconds, undefined, {
        signal: input.abortSignal,
      }).catch((error: unknown) => {
        if (!input.abortSignal?.aborted) throw error;
      });

      if (input.abortSignal?.aborted) {
        controller.close();

        return;
      }
    }

    controller.close();
  }
}

/**
 * The only capability a caller needs to answer a turn. Narrower than the whole
 * service on purpose: `RunStreamBridgeService` has private fields, so a
 * structural stub can never satisfy it and every test faking it needs a cast.
 */
export type RunStreamResponder = Pick<
  RunStreamBridgeService,
  'createUiMessageStreamResponse'
>;
