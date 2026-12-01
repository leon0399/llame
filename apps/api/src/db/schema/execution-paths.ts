import { type InferSelectModel, sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  foreignKey,
  index,
  pgPolicy,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { timestamptz } from '../columns';
import { users } from './auth';
import { chatJobs } from './chat-jobs';
import { chats, runs } from './chats';
import { checkouts } from './repositories';

export type ExecutionPathUseKind =
  | 'run_root'
  | 'native_attempt'
  | 'background_job'
  | 'chat_creation';

export type ExecutionPathUseState =
  | 'pending'
  | 'admitted'
  | 'unknown'
  | 'settled';

export type CheckoutRemovalState =
  | 'pending'
  | 'sealed'
  | 'unknown'
  | 'incomplete'
  | 'succeeded'
  | 'failed';

type UseCheckColumns = {
  [
    K in
      | 'kind'
      | 'state'
      | 'canonicalPath'
      | 'runId'
      | 'chatId'
      | 'daemonEpoch'
      | 'evidenceId'
      | 'settledAt'
      | 'toolCallId'
      | 'jobId'
      | 'attestedBy'
      | 'attestedAt'
  ]: AnyPgColumn;
};

function executionUseChecks(t: UseCheckColumns) {
  return [
    check(
      'execution_path_uses_kind_check',
      sql`${t.kind} IN ('run_root', 'native_attempt', 'background_job', 'chat_creation')`,
    ),
    check(
      'execution_path_uses_state_check',
      sql`${t.state} IN ('pending', 'admitted', 'unknown', 'settled')`,
    ),
    check(
      'execution_path_uses_path_check',
      sql`left(${t.canonicalPath}, 1) = '/'`,
    ),
    check(
      'execution_path_uses_evidence_check',
      sql`(${t.daemonEpoch} IS NULL) = (${t.evidenceId} IS NULL)`,
    ),
    check(
      'execution_path_uses_admitted_check',
      sql`${t.state} <> 'admitted' OR ${t.evidenceId} IS NOT NULL`,
    ),
    check(
      'execution_path_uses_settled_check',
      sql`(${t.state} = 'settled') = (${t.settledAt} IS NOT NULL)`,
    ),
    check(
      'execution_path_uses_source_check',
      sql`(${t.kind} = 'run_root' AND ${t.runId} IS NOT NULL AND ${t.chatId} IS NULL AND ${t.toolCallId} IS NULL AND ${t.jobId} IS NULL) OR (${t.kind} = 'native_attempt' AND ${t.runId} IS NOT NULL AND ${t.chatId} IS NULL AND ${t.toolCallId} IS NOT NULL AND ${t.jobId} IS NULL) OR (${t.kind} = 'background_job' AND ${t.runId} IS NOT NULL AND ${t.chatId} IS NULL AND ${t.toolCallId} IS NOT NULL AND ${t.jobId} IS NOT NULL) OR (${t.kind} = 'chat_creation' AND ${t.runId} IS NULL AND ${t.chatId} IS NOT NULL AND ${t.toolCallId} IS NULL AND ${t.jobId} IS NULL)`,
    ),
    check(
      'execution_path_uses_attestation_check',
      sql`(${t.attestedBy} IS NULL) = (${t.attestedAt} IS NULL)`,
    ),
  ];
}

type RemovalCheckColumns = {
  [
    K in
      | 'state'
      | 'canonicalPath'
      | 'checkoutId'
      | 'daemonEpoch'
      | 'evidenceId'
      | 'completedAt'
      | 'attestedBy'
      | 'attestedAt'
  ]: AnyPgColumn;
};

function removalOperationChecks(t: RemovalCheckColumns) {
  return [
    check(
      'checkout_removal_operations_state_check',
      sql`${t.state} IN ('pending', 'sealed', 'unknown', 'incomplete', 'succeeded', 'failed')`,
    ),
    check(
      'checkout_removal_operations_path_check',
      sql`left(${t.canonicalPath}, 1) = '/'`,
    ),
    check(
      'checkout_removal_operations_checkout_check',
      sql`${t.checkoutId} IS NOT NULL OR ${t.state} IN ('succeeded', 'failed')`,
    ),
    check(
      'checkout_removal_operations_evidence_check',
      sql`(${t.daemonEpoch} IS NULL) = (${t.evidenceId} IS NULL)`,
    ),
    check(
      'checkout_removal_operations_sealed_check',
      sql`${t.state} <> 'sealed' OR ${t.evidenceId} IS NOT NULL`,
    ),
    check(
      'checkout_removal_operations_completed_check',
      sql`(${t.state} IN ('succeeded', 'failed')) = (${t.completedAt} IS NOT NULL)`,
    ),
    check(
      'checkout_removal_operations_attestation_check',
      sql`(${t.attestedBy} IS NULL) = (${t.attestedAt} IS NULL)`,
    ),
  ];
}

// Protection has an independent lifetime: deleting a Chat, Run, job, or owner
// must not cascade away evidence of an executor that may still be running.
export const executionPathUses = pgTable(
  'execution_path_uses',
  {
    id: uuid('id').primaryKey(),
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    runId: uuid('run_id'),
    chatId: uuid('chat_id'),
    jobId: uuid('job_id'),
    toolCallId: text('tool_call_id'),
    kind: text('kind').$type<ExecutionPathUseKind>().notNull(),
    machineName: text('machine_name').notNull(),
    machineInstanceId: uuid('machine_instance_id').notNull(),
    canonicalPath: text('canonical_path').notNull(),
    // The private daemon registry owns the descriptor-bound physical proof.
    // Both identifiers are required before admission; restart invalidates them.
    daemonEpoch: uuid('daemon_epoch'),
    evidenceId: uuid('evidence_id'),
    state: text('state')
      .$type<ExecutionPathUseState>()
      .notNull()
      .default('pending'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    settledAt: timestamptz('settled_at'),
    attestedBy: text('attested_by'),
    attestedAt: timestamptz('attested_at'),
  },
  (t) => [
    foreignKey({
      name: 'execution_path_uses_run_owner_fk',
      columns: [t.runId, t.ownerUserId],
      foreignColumns: [runs.id, runs.userId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'execution_path_uses_job_owner_fk',
      columns: [t.jobId, t.ownerUserId],
      foreignColumns: [chatJobs.id, chatJobs.ownerUserId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'execution_path_uses_chat_owner_fk',
      columns: [t.chatId, t.ownerUserId],
      foreignColumns: [chats.id, chats.ownerUserId],
    }).onDelete('restrict'),
    index('execution_path_uses_machine_active_idx')
      .on(t.machineInstanceId)
      .where(sql`${t.state} <> 'settled'`),
    index('execution_path_uses_run_idx').on(t.runId),
    index('execution_path_uses_chat_idx').on(t.chatId),
    uniqueIndex('execution_path_uses_active_run_root_idx')
      .on(t.runId, t.machineInstanceId, t.canonicalPath)
      .where(sql`${t.kind} = 'run_root' AND ${t.state} <> 'settled'`),
    ...executionUseChecks(t),
    pgPolicy('execution_path_uses_owner', {
      using: sql`owner_user_id = current_setting('app.current_user_id', true)`,
    }),
  ],
).enableRLS();

export const checkoutRemovalOperations = pgTable(
  'checkout_removal_operations',
  {
    id: uuid('id').primaryKey(),
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    // Terminal operations detach this reference before metadata deletion.
    // The operation ID and target remain available for recovery auditing.
    checkoutId: uuid('checkout_id'),
    machineName: text('machine_name').notNull(),
    machineInstanceId: uuid('machine_instance_id').notNull(),
    canonicalPath: text('canonical_path').notNull(),
    force: boolean('force').notNull(),
    daemonEpoch: uuid('daemon_epoch'),
    evidenceId: uuid('evidence_id'),
    state: text('state')
      .$type<CheckoutRemovalState>()
      .notNull()
      .default('pending'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    completedAt: timestamptz('completed_at'),
    attestedBy: text('attested_by'),
    attestedAt: timestamptz('attested_at'),
  },
  (t) => [
    foreignKey({
      name: 'checkout_removal_operations_checkout_owner_fk',
      columns: [t.ownerUserId, t.checkoutId],
      foreignColumns: [checkouts.ownerUserId, checkouts.id],
    }).onDelete('restrict'),
    index('checkout_removal_operations_machine_active_idx')
      .on(t.machineInstanceId)
      .where(sql`${t.state} NOT IN ('succeeded', 'failed')`),
    uniqueIndex('checkout_removal_operations_active_checkout_idx')
      .on(t.checkoutId)
      .where(sql`${t.state} NOT IN ('succeeded', 'failed')`),
    ...removalOperationChecks(t),
    pgPolicy('checkout_removal_operations_owner', {
      using: sql`owner_user_id = current_setting('app.current_user_id', true)`,
    }),
  ],
).enableRLS();

export type ExecutionPathUse = InferSelectModel<typeof executionPathUses>;

export type CheckoutRemovalOperation = InferSelectModel<
  typeof checkoutRemovalOperations
>;
