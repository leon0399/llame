import { type GitWorktreeRemovalInspection } from '@workspace/machine-protocol';
import { and, eq } from 'drizzle-orm';

import { tryCreationTransactionLock } from '../../chats/chat-creation-lock';
import { ChatsRepository } from '../../chats/chats-repository';
import { runs } from '../../db/schema';
import { type Db } from '../../db/tenant-db.service';
import {
  type ExecutorGit,
  type ExecutorTarget,
} from '../../machines/executor-git.service';
import { nonTerminalRun } from '../../runs/run-status';
import { tryExecutionPathLock } from '../../execution-paths/execution-path-lock';
import { OperatorRecoveryError } from './recovery-errors';
import { type ChatCreationUseRecord } from './recovery-records';

type RecoveryExecutors = Pick<
  ExecutorGit,
  'executorPath' | 'inspectWorktreeRemoval'
>;

function creationAuditCandidate(
  executors: RecoveryExecutors,
  record: ChatCreationUseRecord,
) {
  const candidates = record.attempts.flatMap((attempt) => {
    const repository = attempt.decisions[0]?.path;
    const target = attempt.worktreeDirectory;

    if (repository === undefined || target === undefined) return [];

    const executorTarget: ExecutorTarget = {
      executorId: record.use.machineName,
      machine: record.use.machineName,
      path: repository,
    };

    try {
      const declared = [
        target,
        ...attempt.decisions
          .filter((decision) => decision.decision.decision === 'allow')
          .map((decision) => decision.path),
      ];

      return declared.some(
        (path) =>
          executors.executorPath(executorTarget, path) ===
          record.use.canonicalPath,
      )
        ? [{ executorTarget, repository, target }]
        : [];
    } catch {
      return [];
    }
  });

  return candidates.at(-1);
}

export async function inspectChatCreation(
  executors: RecoveryExecutors,
  record: ChatCreationUseRecord,
): Promise<GitWorktreeRemovalInspection> {
  const candidate = creationAuditCandidate(executors, record);

  if (candidate === undefined) {
    throw new OperatorRecoveryError(
      'Recovery could not verify the creation audit.',
    );
  }

  try {
    return await executors.inspectWorktreeRemoval(
      candidate.executorTarget,
      candidate.repository,
      candidate.target,
    );
  } catch {
    throw new OperatorRecoveryError(
      'Recovery could not inspect the creation worktree.',
    );
  }
}

export function consistentChatCreationInspection(
  inspection: GitWorktreeRemovalInspection,
): boolean {
  return (
    inspection.status === 'ok' &&
    inspection.directory !== 'unknown' &&
    inspection.registration !== 'unknown' &&
    (inspection.directory === 'missing') ===
      (inspection.registration === 'missing')
  );
}

export async function verifyChatCreationFence(
  tx: Db,
  owner: string,
  chatId: string,
  machineInstanceId: string,
): Promise<void> {
  if ((await new ChatsRepository(tx).lock(chatId, owner)) === undefined)
    throw new OperatorRecoveryError('Recovery state changed.');

  if (!(await tryCreationTransactionLock(tx, chatId)))
    throw new OperatorRecoveryError(
      'Recovery found an active chat-creation request.',
    );

  const [activeRun] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(eq(runs.chatId, chatId), eq(runs.userId, owner), nonTerminalRun()),
    )
    .limit(1);

  if (activeRun !== undefined)
    throw new OperatorRecoveryError(
      'Recovery found an active Run for the Chat.',
    );

  if (!(await tryExecutionPathLock(tx, machineInstanceId)))
    throw new OperatorRecoveryError('Recovery found an active Machine use.');
}
