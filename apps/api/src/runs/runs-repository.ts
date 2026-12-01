/**
 * RunsRepository and RunEventsRepository (#48) — owner-scoped access to the
 * durable run pipeline's state (SPEC §9.3–§9.4).
 *
 * Same defense-in-depth contract as the other repositories: every query filters
 * by userId in addition to RLS (`runs_owner` / run_events SELECT+INSERT
 * policies). run_events is append-only — there are deliberately no
 * update/delete methods.
 */
import { randomUUID } from 'node:crypto';

import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
  type SQL,
} from 'drizzle-orm';
import {
  chats,
  messages,
  runEvents,
  runs,
  type Chat,
  type FollowUpAction,
  type Run,
  type RunEvent,
  type RunKind,
  type RunStatus,
} from '../db/schema';
import { ChatDeliveriesRepository } from '../chats/chat-deliveries.repository';
import { type Db } from '../db/tenant-db.service';
import { notifyRunControl } from './run-control';
import {
  findLatestReplyRunIdBefore,
  findTriggerSeq,
} from './run-reply-lookups';
import {
  claimableRunPredicate,
  markFinishedPredicate,
  markFinishedUpdate,
  nonTerminalRun,
  type MarkFinishedOptions,
  type MarkStartedOptions,
  type TerminalRunStatus,
} from './run-status';
import type { PermissionMode } from '../tools/permissions/permission-mode';

/** A completed run paired with the sequence of its triggering user message. */
export type CompletedRunWithTrigger = {
  readonly run: Run;
  readonly triggeringUserSeq: number;
};

/** A Run whose dispatch transaction ran: it wrote its availability record. */
export function dispatchedRunPredicate(): SQL {
  return sql`(${isNotNull(runs.turnToolAvailability)} or ${eq(runs.status, 'completed')})`;
}

/** What one Run row records; an absent optional field lets the column default apply. */
export type RunCreateInput = {
  id?: string;
  chatId: string;
  messageId: string | null;
  userId: string;
  modelId: string;
  /** Defaults to `modelId`: the selector that resolved to this model. */
  selector?: string | undefined;
  kind?: RunKind | undefined;
  /** Resolved at accept time. Absent stores NULL: the run sends no effort. */
  effort?: string | undefined;
  /** Defaults to `effort`. */
  selectedEffort?: string | undefined;
  /** The Chat selection revision admission read; absent stores NULL. */
  selectionRevision?: number | undefined;
  /** Accepted at message time; absent lets the database default to `default`. */
  permissionMode?: PermissionMode | undefined;
  /** Defaults to owner; copied from the originating item for promotion. */
  origin?: Run['origin'] | undefined;
  /** The follow-up action that started this Run; absent for a chat send. */
  followUpAction?: FollowUpAction | undefined;
  /** The earlier Run this follow-up Run acts on; absent for a chat send. */
  sourceRunId?: string | undefined;
};

/** The insert values of one queued turn or compaction Run. */
function runInsertValues(
  input: RunCreateInput,
  workspacePin: Chat['workspacePin'],
): typeof runs.$inferInsert {
  const selectedEffort = input.selectedEffort ?? input.effort;

  const values: typeof runs.$inferInsert = {
    chatId: input.chatId,
    messageId: input.messageId,
    userId: input.userId,
    modelId: input.modelId,
    selector: input.selector ?? input.modelId,
    origin: input.origin ?? 'owner',
    workspacePin,
  };

  if (input.kind !== undefined) values.kind = input.kind;

  if (input.effort !== undefined) values.effort = input.effort;

  if (selectedEffort !== undefined) values.selectedEffort = selectedEffort;

  if (input.selectionRevision !== undefined) {
    values.selectionRevision = input.selectionRevision;
  }

  if (input.permissionMode !== undefined) {
    values.permissionMode = input.permissionMode;
  }

  if (input.followUpAction !== undefined) {
    values.followUpAction = input.followUpAction;
  }

  if (input.sourceRunId !== undefined) values.sourceRunId = input.sourceRunId;

  if (input.id !== undefined) values.id = input.id;

  return values;
}

export class RunsRepository {
  constructor(private readonly db: Db) {}

  /**
   * Create a queued turn or compaction Run. The worker resolves
   * prompt/catalog context at execution time, so no snapshot is required.
   *
   * `modelId` is the model this Run will call. `selector` records what the
   * request named (`@role` or an exact model id) and `selectedEffort` the
   * effort the Chat's selection stored; both default to the served values so a
   * caller that has only one of them (every test fixture, and any caller
   * outside the admission paths) stays correct without repeating itself.
   */
  async create(input: RunCreateInput): Promise<Run> {
    const [chat] = await this.db
      .select({ workspacePin: chats.workspacePin })
      .from(chats)
      .where(
        and(eq(chats.id, input.chatId), eq(chats.ownerUserId, input.userId)),
      )
      .for('update')
      .limit(1);

    if (chat === undefined) {
      throw new Error('Chat not found for Run admission');
    }

    const [created] = await this.db
      .insert(runs)
      .values(runInsertValues(input, chat.workspacePin))
      .returning();

    return created;
  }

  /**
   * Most recent run by triggering-message sequence, optionally bounded to
   * triggering messages strictly before `beforeSeq` and narrowed by extra
   * predicates. Created-at/id only break retry ties for one message; message
   * seq remains the primary conversation order.
   */
  async findMostRecentByMessageSequence(
    chatId: string,
    userId: string,
    options?: { beforeSeq?: number },
    ...extra: Array<SQL>
  ): Promise<CompletedRunWithTrigger | undefined> {
    const rows = await this.db
      .select({ runs, triggeringSeq: messages.seq })
      .from(runs)
      .innerJoin(
        messages,
        and(eq(runs.messageId, messages.id), eq(runs.chatId, messages.chatId)),
      )
      .where(
        and(
          eq(runs.chatId, chatId),
          eq(runs.userId, userId),
          ...extra,
          ...(options?.beforeSeq !== undefined
            ? [lt(messages.seq, options.beforeSeq)]
            : []),
        ),
      )
      .orderBy(desc(messages.seq), desc(runs.createdAt), desc(runs.id))
      .limit(1);

    const row = rows[0];

    return row === undefined
      ? undefined
      : { run: row.runs, triggeringUserSeq: row.triggeringSeq };
  }

  /**
   * Most recent successfully completed run by triggering-message sequence, with
   * the sequence of the turn it answered. Unlike the general model-selection
   * lookup, this excludes failed runs and requires the winning attempt link
   * needed to read its system receipt. Callers key epochs and measured sizes on
   * `triggeringUserSeq` rather than on the reply's own row: a retried assistant
   * row is rewritten in place and keeps its sequence.
   */
  async findMostRecentCompletedByChatMessageSequence(
    chatId: string,
    userId: string,
    options?: { beforeSeq?: number },
  ): Promise<CompletedRunWithTrigger | undefined> {
    return this.findMostRecentByMessageSequence(
      chatId,
      userId,
      options,
      eq(runs.status, 'completed'),
      isNotNull(runs.completedAttemptId),
    );
  }

  /**
   * The completed Run that produced the newest reply before `beforeSeq`: the
   * Run that reply's usage names, or the most recent completed turn when the
   * usage names none. A reply a later Run replaced still names the Run that
   * produced the answer the model read, which is the source compaction's model
   * and receipt come from (model-system-prompts).
   */
  async findCompletedReplyRunBefore(
    chatId: string,
    userId: string,
    options: { beforeSeq: number },
  ): Promise<CompletedRunWithTrigger | undefined> {
    const namedRunId = await findLatestReplyRunIdBefore(
      this.db,
      chatId,
      userId,
      options.beforeSeq,
    );

    if (namedRunId !== undefined) {
      const named = await this.findById(namedRunId, userId);

      // The same link the sequence lookup requires: a completed Run records the
      // attempt that produced its answer, and only that Run's receipt describes
      // the context the model read.
      if (named?.status === 'completed' && named.completedAttemptId !== null) {
        const trigger = await findTriggerSeq(this.db, chatId, named.messageId);

        if (trigger !== undefined) {
          return { run: named, triggeringUserSeq: trigger };
        }
      }
    }

    return this.findMostRecentCompletedByChatMessageSequence(
      chatId,
      userId,
      options,
    );
  }

  /**
   * Most recent dispatched run by triggering-message sequence: one whose
   * dispatch transaction wrote its availability record (`[]` included), or one
   * that completed, which covers runs older than the record. A run that ended
   * before any request carries a null record and is never a baseline.
   */
  async findMostRecentDispatchedByChatMessageSequence(
    chatId: string,
    userId: string,
    options: { beforeSeq: number },
  ): Promise<CompletedRunWithTrigger | undefined> {
    return this.findMostRecentByMessageSequence(
      chatId,
      userId,
      options,
      dispatchedRunPredicate(),
    );
  }

  /** A chat's runs, oldest-first. Owner-scoped. */
  async findByChatId(chatId: string, userId: string): Promise<Array<Run>> {
    return this.db
      .select()
      .from(runs)
      .where(and(eq(runs.chatId, chatId), eq(runs.userId, userId)))
      .orderBy(asc(runs.createdAt));
  }

  /**
   * The most recent dispatched Run of one triggering message itself, or the
   * most recent dispatched turn before it when the message's Runs never
   * dispatched (turn-actions D8). A follow-up Run compares tool availability
   * with the earlier Run of its own message, which a sequence-bounded lookup
   * can never reach.
   */
  async findDispatchedBaselineForTurn(
    chatId: string,
    userId: string,
    turn: { messageId: string; beforeSeq: number },
  ): Promise<CompletedRunWithTrigger | undefined> {
    return (
      (await this.findMostRecentByMessageSequence(
        chatId,
        userId,
        undefined,
        dispatchedRunPredicate(),
        eq(runs.messageId, turn.messageId),
      )) ??
      this.findMostRecentDispatchedByChatMessageSequence(chatId, userId, {
        beforeSeq: turn.beforeSeq,
      })
    );
  }

  /**
   * The Chat's newest Run — the Run the history read reports and the one the
   * follow-up actions judge (turn-actions D12). Owner-scoped; `createdAt` and
   * `id` break ties between Runs created in one transaction. Returns
   * undefined for a Chat with no Run.
   */
  async findLatestByChatId(
    chatId: string,
    userId: string,
  ): Promise<Run | undefined> {
    const rows = await this.db
      .select()
      .from(runs)
      .where(and(eq(runs.chatId, chatId), eq(runs.userId, userId)))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(1);

    return rows[0];
  }

  /**
   * The chat's active (non-terminal) run, if any — well-defined because the
   * per-chat single-flight index admits at most one. Owner-scoped.
   */
  async findActiveByChatId(
    chatId: string,
    userId: string,
  ): Promise<Run | undefined> {
    const rows = await this.db
      .select()
      .from(runs)
      .where(
        and(eq(runs.chatId, chatId), eq(runs.userId, userId), nonTerminalRun()),
      )
      .limit(1);

    return rows[0];
  }

  /**
   * The caller's ACTIVE (non-terminal) runs across all their chats, with each
   * run's chat title — for re-hydrating completion notifications after a page
   * reload (the in-memory tracker is wiped on reload). Owner-scoped: the
   * `runs_owner` RLS on `user_id` + the explicit `userId` filter, and the chats
   * INNER JOIN is itself owner-scoped by `chats_owner`. Independent of chat
   * visibility — a public/shared chat's run belongs to its owner, never a viewer.
   */
  async findActiveByUser(userId: string): Promise<
    Array<{
      id: string;
      chatId: string;
      chatTitle: string | null;
      status: RunStatus;
      createdAt: Date;
      awaiting: Run['awaiting'];
    }>
  > {
    return this.db
      .select({
        id: runs.id,
        chatId: runs.chatId,
        chatTitle: chats.title,
        status: runs.status,
        createdAt: runs.createdAt,
        awaiting: runs.awaiting,
      })
      .from(runs)
      .innerJoin(chats, eq(runs.chatId, chats.id))
      .where(and(eq(runs.userId, userId), nonTerminalRun()))
      .orderBy(asc(runs.createdAt));
  }

  /** Find one run, owner-scoped. */
  async findById(runId: string, userId: string): Promise<Run | undefined> {
    const rows = await this.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.userId, userId)))
      .limit(1);

    return rows[0];
  }

  /** Redelivery can reclaim a Run after worker heartbeat loss. Suspended Runs
   * and jobs with stale queue identity cannot claim it. */
  async markStarted(
    runId: string,
    userId: string,
    options?: MarkStartedOptions,
  ): Promise<Run | undefined> {
    const identity = options?.expectedQueueIdentity;

    const [updated] = await this.db
      .update(runs)
      .set({
        status: 'running_model' satisfies RunStatus,
        startedAt: new Date(),
        activeAttemptId: options?.attemptId ?? randomUUID(),
        ...(options?.workerId !== undefined && { workerId: options.workerId }),
      })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.userId, userId),
          isNull(runs.cancelRequestedAt),
          claimableRunPredicate(identity),
        ),
      )
      .returning();

    return updated;
  }

  /**
   * Supersede prior attempts (#48 single-flight): cancel every non-terminal
   * run for a message, returning what was cancelled. A retry of a turn whose
   * previous attempt died silently frees the chat's single-flight slot in the
   * same transaction that creates the fresh run.
   */
  async cancelActiveRunsForMessage(
    messageId: string,
    userId: string,
  ): Promise<Array<Run>> {
    const cancelled = await this.db
      .update(runs)
      .set({ status: 'cancelled' satisfies RunStatus, finishedAt: new Date() })
      .where(
        and(
          eq(runs.messageId, messageId),
          eq(runs.userId, userId),
          nonTerminalRun(),
        ),
      )
      .returning();

    for (const run of cancelled) {
      const deliveries = new ChatDeliveriesRepository(this.db);
      await deliveries.returnUndispatchedJobNotices(run);
      await deliveries.pauseBehind(run);
    }

    return cancelled;
  }

  /**
   * Request cancellation (#48): stamps cancel_requested_at atomically, only on
   * a run that is not already terminal and not already cancel-requested, and
   * sends it on the run-control channel (on commit). Returns undefined when the
   * guard (or scope) missed — the caller reads again to tell why.
   */
  async requestCancel(runId: string, userId: string): Promise<Run | undefined> {
    const [updated] = await this.db
      .update(runs)
      .set({ cancelRequestedAt: new Date() })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.userId, userId),
          isNull(runs.cancelRequestedAt),
          nonTerminalRun(),
        ),
      )
      .returning();

    if (updated) {
      await notifyRunControl(this.db, { runId, kind: 'cancel' });
    }

    return updated;
  }

  /**
   * Transition a run to a terminal status and stamp finishedAt. Terminal
   * states are immutable: the WHERE excludes already-finished runs, so a late
   * stream callback cannot overwrite expired/cancelled (first writer wins).
   * Returns undefined when the run was already terminal (or not owned).
   */
  async markFinished(
    runId: string,
    userId: string,
    status: TerminalRunStatus,
    options?: MarkFinishedOptions,
  ): Promise<Run | undefined> {
    const [updated] = await this.db
      .update(runs)
      .set(markFinishedUpdate(status, options))
      .where(
        markFinishedPredicate(
          runId,
          userId,
          options?.attemptId,
          options?.expectedQueueIdentity,
        ),
      )
      .returning();

    // Return notices for this undispatched segment only after winning terminal
    // arbitration, in the same transaction as the terminal state change.
    if (updated) {
      const deliveries = new ChatDeliveriesRepository(this.db);
      await deliveries.returnUndispatchedJobNotices(updated);
      await deliveries.pauseBehind(updated);
    }

    return updated;
  }

  /**
   * Conditionally update a non-terminal run only when the caller's attempt
   * is still the active one. Returns the updated row, or undefined when the
   * run was reclaimed, terminal, or not owned.
   */
  async updateForAttempt(
    runId: string,
    userId: string,
    attemptId: string,
    set: Partial<typeof runs.$inferInsert>,
  ): Promise<Run | undefined> {
    const [updated] = await this.db
      .update(runs)
      .set(set)
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.userId, userId),
          eq(runs.activeAttemptId, attemptId),
          nonTerminalRun(),
        ),
      )
      .returning();

    return updated;
  }
}

/**
 * The run lifecycle vocabulary (SPEC §9.4). Typed so a misspelled event can't
 * silently enter the authoritative append-only log.
 *
 * INVARIANT: every terminal writer changes the run status in the same
 * transaction that appends the matching `run.<status>` event. Most paths use
 * `RunExecutionService.finishRun`; pre-execution worker/dispatch paths enforce
 * the same coupling directly. The SSE replay loop
 * (runs.controller.ts) relies on this to re-read the status only on passes
 * that drained events — every terminal writer, including the `runs.dead`
 * retry-exhaustion consumer (durable-run-workers D7), MUST append its matching
 * terminal event (`run.expired`) in the
 * same transaction, or that loop idles until its connection cap.
 */
export type RunEventType =
  | 'run.created'
  | 'run.started'
  // The write-once Project selection frozen before the first dispatch
  // (project-discovery D2). Private owner-only control metadata: the `project`
  // context item is the only model-visible contribution of the selection.
  | 'run.project_bound'
  | 'model.requested'
  | 'model.retrying'
  | 'model.superseded'
  | 'run.quota_recovered'
  | 'model.delta'
  | 'model.completed'
  | 'run.completed'
  | 'run.failed'
  | 'run.cancelled'
  | 'run.expired'
  // The kept parts of a Continue Run: appended by admission right after
  // `run.created`, so every attempt starts from the same completed steps.
  | 'run.continued'
  | 'reasoning.delta'
  // Tool-calling loop (SPEC §9.4 tool.* vocabulary): requested (model called
  // an advertised tool, or a refused/hallucinated call was recorded) ->
  // started (input validated, execute() about to run — never fires for a
  // refusal) -> completed (result, success or error). A distinct run-level
  // event marks the step cap (D5: never shoehorned into tool.completed).
  | 'tool.requested'
  | 'tool.started'
  | 'tool.completed'
  | 'native.attempt'
  | 'native.result'
  | 'run.step_cap_reached'
  | 'run.compaction_disabled'
  | 'run.compaction_failed'
  // A background-job wait suspends and resumes the same Run.
  | 'run.suspended'
  | 'run.resumed'
  // A delivery moved the Run to a new user message and attempt (run-steering
  // D4): appended in the delivery transaction, after the closed reply's usage.
  | 'run.delivered'
  // A model switch inside a Run (model-roles D6): names the prior and the new
  // model with their efforts, the closed failure class, the host message, and
  // the switch's origin (`owner` or `policy`). Appended after the delivery.
  | 'model.switched';

export class RunEventsRepository {
  constructor(private readonly db: Db) {}

  /**
   * Append one event. Write ownership is enforced by RLS (the INSERT policy's
   * WITH CHECK: the run must belong to the current tenant); no read-back
   * pre-check — the insert is atomic.
   */
  async append(
    runId: string,
    eventType: RunEventType,
    // eslint-disable-next-line anti-slop/no-unknown-parameters -- the run_events.payload JSONB column accepts a discriminated-union shape keyed by `eventType` (see RunEventType above); every caller (run-execution.service.ts's `enqueueEvent`) already constructs the correct literal shape before calling this -- the repository's job is the atomic INSERT, not re-validating what its caller already built.
    payload?: unknown,
  ): Promise<RunEvent> {
    const [created] = await this.db
      .insert(runEvents)
      .values({ runId, eventType, payload })
      .returning();

    return created;
  }

  async latestSequence(runId: string, userId: string): Promise<number> {
    const [row] = await this.db
      .select({ sequence: runEvents.sequence })
      .from(runEvents)
      .innerJoin(runs, eq(runEvents.runId, runs.id))
      .where(and(eq(runEvents.runId, runId), eq(runs.userId, userId)))
      .orderBy(desc(runEvents.sequence))
      .limit(1);

    return row?.sequence ?? 0;
  }

  /**
   * The first event of `eventType` this Run holds (the newest with
   * `newest`), or undefined. Owner-scoped like every read here; the first
   * serves the single `run.created` and `run.continued` events a Run has.
   */
  async findFirstByType(
    runId: string,
    userId: string,
    eventType: RunEventType,
    { newest = false }: { newest?: boolean } = {},
  ): Promise<RunEvent | undefined> {
    const [row] = await this.db
      .select()
      .from(runEvents)
      .innerJoin(runs, eq(runEvents.runId, runs.id))
      .where(
        and(
          eq(runEvents.runId, runId),
          eq(runs.userId, userId),
          eq(runEvents.eventType, eventType),
        ),
      )
      .orderBy(newest ? desc(runEvents.sequence) : asc(runEvents.sequence))
      .limit(1);

    return row?.run_events;
  }

  /**
   * Cursor read for replay (SPEC §9.4): events for a run, sequence-ascending,
   * strictly after `afterSequence` when given. Owner-scoped via join to runs.
   */
  async listByRunId(
    runId: string,
    userId: string,
    options?: {
      afterSequence?: number;
      eventTypes?: ReadonlyArray<RunEventType>;
      attemptId?: string;
      limit?: number;
    },
  ): Promise<Array<RunEvent>> {
    const predicates = [eq(runEvents.runId, runId), eq(runs.userId, userId)];

    if (options?.afterSequence !== undefined) {
      predicates.push(gt(runEvents.sequence, options.afterSequence));
    }

    if (options?.attemptId !== undefined) {
      predicates.push(
        sql`${runEvents.payload}->>'attemptId' = ${options.attemptId}`,
      );
    }

    if (options?.eventTypes !== undefined) {
      predicates.push(inArray(runEvents.eventType, [...options.eventTypes]));
    }

    const query = this.db
      .select()
      .from(runEvents)
      .innerJoin(runs, eq(runEvents.runId, runs.id))
      .where(and(...predicates))
      .orderBy(asc(runEvents.sequence));

    const rows =
      options?.limit === undefined
        ? await query
        : await query.limit(options.limit);

    return rows.map((r) => r.run_events);
  }
}
