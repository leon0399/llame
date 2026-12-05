import {
  Body,
  HttpCode,
  ConflictException,
  Controller,
  Get,
  Inject,
  Logger,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiBody,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request } from 'express';

import { CurrentUser } from '../auth/auth-context';
import { sseEventSchema } from '../chats/create-chat-message.api-docs';
import { withoutRetainedMediaPayload } from '../chats/retained-media-egress';
import { withoutProviderMetadataPayload } from '../chats/provider-metadata-egress';
import { TenantDbService, type TenantRunner } from '../db/tenant-db.service';
import { type Run, type RunEvent } from '../db/schema';
import { isRecord } from '@workspace/runtime-safety';
import { RunWaitService } from './run-wait.service';
import { retryRunTransaction } from './run-transaction';
import { NextCandidateService } from './control/next-candidate.service';
import { NextCandidateUnavailableError } from '../models/models.service';
import { RunEventsRepository, RunsRepository } from './runs-repository';
import { SystemPromptReceiptsRepository } from './system-prompt-receipts.repository';
import { isTerminalRunStatus, isWaitingRunStatus } from './run-status';
import {
  ContextReceiptResponse,
  ListRunEventsQuery,
  RunResponse,
  attemptModelSelections,
  toContextReceiptResponse,
  toRunResponse,
  UpdateRunDto,
} from './dto/runs.dto';

/** Poll cadence for new events while a run is in flight. */
const EVENT_POLL_MS = 500;

/** Hard cap on one SSE connection — clients reconnect with their cursor. */
const MAX_STREAM_MS = 5 * 60 * 1000;

type RunEventRequest = Pick<Request, 'headers' | 'destroyed'>;

type RunEventResponse = {
  readonly writableEnded: boolean;
  status(code: number): void;
  setHeader(name: string, value: string): void;
  flushHeaders(): void;
  write(chunk: string): void;
  end(): void;
};

/**
 * Run read surface (#48/#49, SPEC §9.4) — the durable run row and its
 * replayable event stream. Identity comes only from the verified session
 * (SessionAuthGuard); a cross-tenant run id is indistinguishable from a
 * missing one (404, no existence leak).
 */
@ApiTags('runs')
@Controller('api/v1/runs')
export class RunsController {
  private readonly logger = new Logger(RunsController.name);

  constructor(
    @Inject(TenantDbService)
    private readonly tenantDb: TenantRunner,
    @Inject(RunWaitService)
    private readonly runWait: Pick<RunWaitService, 'wakeInTransaction'>,
    @Inject(NextCandidateService)
    private readonly nextCandidates: Pick<
      NextCandidateService,
      'moveWaitingRun'
    >,
  ) {}

  @Get(':id')
  @ApiOperation({ operationId: 'getRun' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: RunResponse })
  @ApiUnauthorizedResponse()
  @ApiNotFoundResponse({ description: 'Run not found or not owned' })
  async getRun(
    @CurrentUser() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<RunResponse> {
    const run = await this.findOwnedRun(id, userId);

    return toRunResponse(run);
  }

  @Get(':id/context-receipt')
  @ApiOperation({ operationId: 'getRunContextReceipt' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: ContextReceiptResponse })
  @ApiUnauthorizedResponse()
  @ApiNotFoundResponse({ description: 'Run not found or not owned' })
  async getContextReceipt(
    @CurrentUser() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ContextReceiptResponse> {
    const result = await this.tenantDb.runAs(userId, async (tx) => {
      const run = await new RunsRepository(tx).findById(id, userId);

      if (!run) return undefined;

      const receipts = await new SystemPromptReceiptsRepository(
        tx,
      ).findByOwnedRun(id, userId);

      const requested = await new RunEventsRepository(tx).listByRunId(
        id,
        userId,
        { eventTypes: ['model.requested'] },
      );

      return toContextReceiptResponse(
        run,
        receipts,
        attemptModelSelections(requested),
      );
    });

    if (!result) {
      throw new NotFoundException(`Run ${id} not found`);
    }

    return result;
  }

  /**
   * Cancellation (#48) as a resource PATCH — `{status: 'cancelled'}` is the
   * only client-writable transition. Stamps cancel_requested_at (the durable
   * signal: a queued run is settled at pickup) and sends it on the run-control
   * channel in the same transaction, so the process executing the run stops it
   * mid-flight in any topology.
   * Idempotent: re-cancelling an already cancel-requested run returns 200.
   */
  @Patch(':id')
  @ApiOperation({ operationId: 'updateRun' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: UpdateRunDto })
  @ApiOkResponse({ type: RunResponse })
  @ApiUnauthorizedResponse()
  @ApiNotFoundResponse({ description: 'Run not found or not owned' })
  @ApiConflictResponse({ description: 'Run already finished' })
  async updateRun(
    @CurrentUser() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    // Validated but unread: `cancelled` is the only value the DTO admits.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    @Body() input: UpdateRunDto,
  ): Promise<RunResponse> {
    const { requested, current } = await retryRunTransaction(() =>
      this.tenantDb.runAs(userId, async (tx) => {
        const runs = new RunsRepository(tx);
        let responseRun = await runs.requestCancel(id, userId);
        let current = responseRun ?? (await runs.findById(id, userId));

        if (
          current !== undefined &&
          isWaitingRunStatus(current.status) &&
          current.cancelRequestedAt !== null
        ) {
          const woke = await this.runWait.wakeInTransaction(tx, {
            runId: current.id,
            userId,
            generation: current.wakeGeneration,
            cause: 'cancelled',
          });

          if (woke) {
            current = (await runs.findById(id, userId)) ?? current;

            if (responseRun) responseRun = current;
          }
        }

        return { requested: responseRun, current };
      }),
    );

    if (requested) {
      return toRunResponse(requested);
    }

    // The atomic guard missed: missing/cross-tenant (404), already terminal
    // (409), or already cancel-requested (idempotent 200).
    const run = current ?? (await this.findOwnedRun(id, userId));

    if (isTerminalRunStatus(run.status)) {
      throw new ConflictException('Run already finished');
    }

    return toRunResponse(run);
  }

  /**
   * Continue on next candidate for a Run parked in a quota wait (model-roles
   * D7): ends the wait and moves the same Run onto the next candidate of its
   * role, through the switch record of a `failover` delivery. A Run that cannot
   * switch — not in the wait, a compaction Run, an exact selector, or the last
   * candidate — answers 409 `next_candidate_unavailable`; another owner's Run
   * answers 404 without reading its state.
   */
  @HttpCode(200)
  @Post(':id/next-candidate')
  @ApiOperation({ operationId: 'nextRunCandidate' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: RunResponse })
  @ApiUnauthorizedResponse()
  @ApiNotFoundResponse({ description: 'Run not found or not owned' })
  @ApiConflictResponse({
    description: 'The Run is not in a quota wait or has no next candidate',
  })
  async nextCandidate(
    @CurrentUser() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<RunResponse> {
    const outcome = await this.nextCandidates.moveWaitingRun({
      runId: id,
      userId,
    });

    if (outcome.kind === 'not-found') {
      throw new NotFoundException(`Run ${id} not found`);
    }

    if (outcome.kind === 'unavailable') {
      throw new NextCandidateUnavailableError();
    }

    return toRunResponse(outcome.run);
  }

  /**
   * SSE replay by cursor (SPEC §9.4): emits every stored event after
   * `after_sequence` (each frame's SSE `id:` is its sequence), then keeps
   * polling until the run reaches a terminal status — a refresh resumes from
   * the last id seen with nothing lost. A completed run streams its tail and
   * closes immediately.
   */
  @Get(':id/events')
  @ApiOperation({ operationId: 'streamRunEvents' })
  @ApiTags('streaming')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({
    description:
      'Server-sent events; each frame: id = event sequence, data = {sequence, eventType, payload, createdAt}',
    content: { 'text/event-stream': { schema: sseEventSchema } },
  })
  @ApiUnauthorizedResponse()
  @ApiNotFoundResponse({ description: 'Run not found or not owned' })
  async streamRunEvents(
    @CurrentUser() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListRunEventsQuery,
    @Req() request: RunEventRequest,
    @Res() response: RunEventResponse,
  ): Promise<void> {
    // 404 (including cross-tenant) is decided BEFORE headers are sent.
    const run = await this.findOwnedRun(id, userId);

    response.status(200);
    response.setHeader('content-type', 'text/event-stream');
    response.setHeader('cache-control', 'no-cache, no-transform');
    response.setHeader('connection', 'keep-alive');
    response.flushHeaders();

    // Resume cursor: a native EventSource auto-reconnect re-requests the SAME
    // URL (stale or absent after_sequence) but sends the last `id:` it saw in
    // the Last-Event-ID header (SSE spec) — so the header, when present and
    // valid, wins over the query parameter.
    const cursor = lastEventId(request) ?? query.after_sequence ?? 0;

    try {
      await this.pumpRunEvents({ run, userId, request, response, cursor });
    } catch (error) {
      // Headers are long flushed — the exception filter can't respond on this
      // stream. Log and fall through to the finally, which closes it; the
      // client reconnects with its cursor and loses nothing.
      this.logger.error(
        `Run event stream failed for run ${id}`,
        error instanceof Error ? error.stack : String(error),
      );
    } finally {
      response.end();
    }
  }

  /**
   * Re-checks a run's terminal status after new events drained. Status
   * re-read is gated on drained events by the RunEventType invariant
   * (runs-repository.ts): terminal status transitions always append their
   * run.<status> event in the same transaction, so a terminal run ALWAYS
   * surfaces new events past any cursor — an idle poll can never be hiding a
   * terminal transition. Returns `undefined` if the run was deleted mid-stream
   * (chat delete cascades) — the caller closes out.
   */
  private async refreshTerminalSeen(
    runId: string,
    userId: string,
  ): Promise<boolean | undefined> {
    const current = await this.tenantDb.runAs(userId, (tx) =>
      new RunsRepository(tx).findById(runId, userId),
    );

    return current ? isTerminalRunStatus(current.status) : undefined;
  }

  /** Fetches events past `cursor` and writes each as an SSE frame. */
  private async drainRunEvents(
    runId: string,
    userId: string,
    cursor: number,
    response: RunEventResponse,
  ): Promise<{ cursor: number; count: number }> {
    const events = await this.tenantDb.runAs(userId, (tx) =>
      new RunEventsRepository(tx).listByRunId(runId, userId, {
        afterSequence: cursor,
      }),
    );

    let nextCursor = cursor;

    for (const event of events) {
      response.write(formatSseEvent(event));
      nextCursor = event.sequence;
    }

    return { cursor: nextCursor, count: events.length };
  }

  /**
   * The event-poll loop backing `streamRunEvents`, split out so the caller's
   * try/catch/finally isn't itself one more nesting level around every branch
   * below.
   */
  private async pumpRunEvents(options: {
    run: Run;
    userId: string;
    request: RunEventRequest;
    response: RunEventResponse;
    cursor: number;
  }): Promise<void> {
    const { run, userId, request, response } = options;
    const startedAt = Date.now();
    let cursor = options.cursor;
    let terminalSeen = isTerminalRunStatus(run.status);
    let sendDone = false;
    const clientGone = () => response.writableEnded || request.destroyed;
    const deadlineExceeded = () => Date.now() - startedAt > MAX_STREAM_MS;

    // Both bail conditions below just stop the loop: `sendDone` is only ever
    // set right before its own break, so every other exit — gone client,
    // deadline, or a run deleted mid-stream — leaves it false and the
    // fallthrough `if (sendDone)` below is a no-op. A single `break` per
    // check is therefore behaviorally identical to returning early.
    for (;;) {
      if (clientGone() || deadlineExceeded()) {
        break; // gone: nothing left to send; deadline: client reconnects with its cursor
      }

      const drained = await this.drainRunEvents(
        run.id,
        userId,
        cursor,
        response,
      );

      cursor = drained.cursor;

      // Terminal check AFTER draining, so the tail is never cut off. The
      // status is re-read each pass — the terminal event and status update
      // land in one transaction, but ordering against our poll is not
      // guaranteed, so the status row is the authority.
      if (terminalSeen && drained.count === 0) {
        sendDone = true;
        break;
      }

      if (!terminalSeen && drained.count > 0) {
        const resolved = await this.refreshTerminalSeen(run.id, userId);

        if (resolved === undefined) {
          break;
        }

        terminalSeen = resolved;
      }

      // A gone or deadline-exceeded client naturally falls out on the next
      // pass through the top-of-loop check above.
      if (drained.count === 0) {
        await sleep(EVENT_POLL_MS);
      }
    }

    if (sendDone) {
      response.write('data: [DONE]\n\n');
    }
  }

  private async findOwnedRun(runId: string, userId: string): Promise<Run> {
    const run = await this.tenantDb.runAs(userId, (tx) =>
      new RunsRepository(tx).findById(runId, userId),
    );

    if (!run) {
      throw new NotFoundException(`Run ${runId} not found`);
    }

    return run;
  }
}

/** The SSE Last-Event-ID request header, parsed to a usable cursor. */
function lastEventId(request: RunEventRequest): number | undefined {
  const raw = request.headers['last-event-id'];
  const value = Array.isArray(raw) ? raw[0] : raw;

  // Blank counts as absent: Number('') coerces to 0, which would override a
  // valid query cursor and force a full replay.
  if (value === undefined || value.trim() === '') {
    return undefined;
  }

  const parsed = Number(value);

  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function formatSseEvent(event: RunEvent): string {
  const ownerEvent = ownerEventForSse(event);

  const data = JSON.stringify({
    sequence: ownerEvent.sequence,
    eventType: ownerEvent.eventType,
    payload: ownerEvent.payload ?? null,
    createdAt: ownerEvent.createdAt,
  });

  return `id: ${event.sequence}\ndata: ${data}\n\n`;
}

/**
 * The owner's view of a stored event: no resolved host cwd, no retained read
 * bytes (retain-read-media D4), and no text-part or tool-call provider
 * metadata or `model.delta` part id (design A7) — the adapter's ids and
 * metadata stay on the server.
 */
function ownerEventForSse(event: RunEvent): RunEvent {
  if (!isRecord(event.payload)) {
    return event;
  }

  let payload = withoutRetainedMediaPayload(event.eventType, event.payload);
  payload = withoutProviderMetadataPayload(event.eventType, payload);

  if (
    event.eventType === 'tool.completed' &&
    'consumedJobNoticeIds' in payload
  ) {
    payload = { ...payload };
    delete payload['consumedJobNoticeIds'];
  }

  if (event.eventType === 'native.attempt' && payload['operation'] === 'bash') {
    payload = { ...payload };
    delete payload['path'];
  }

  return payload === event.payload ? event : { ...event, payload };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
