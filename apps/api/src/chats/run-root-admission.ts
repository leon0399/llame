import { type Chat } from '../db/schema';
import { type Db } from '../db/tenant-db.service';
import { type RunUserMessage } from '../runs/run-execution.service';
import {
  type ExecutionPathAdmissionInput,
  ExecutionPathAdmissionService,
} from '../execution-paths/execution-path-admission.service';

export type PendingRootAdmission = ExecutionPathAdmissionInput & {
  readonly useId: string;
};

export type AcceptedRun = {
  runId: string;
  userMessage: RunUserMessage;
  chatId: string;
  userId: string;
  modelId: string;
  readonly rootAdmission?: PendingRootAdmission;
  abortSignal?: AbortSignal;
};

export async function beginPendingRootAdmission(
  service: ExecutionPathAdmissionService | undefined,
  input: {
    readonly tx: Db;
    readonly userId: string;
    readonly chatId: string;
    readonly runId: string;
    readonly chat: Pick<Chat, 'workspaceRoot' | 'workspaceExecutorId'>;
  },
): Promise<PendingRootAdmission | undefined> {
  const machineName = input.chat.workspaceExecutorId;
  const canonicalPath = input.chat.workspaceRoot;

  if (service === undefined || machineName === null || canonicalPath === null)
    return undefined;

  const admission: ExecutionPathAdmissionInput = {
    ownerUserId: input.userId,
    chatId: input.chatId,
    runId: input.runId,
    source: { kind: 'run_root' },
    machineName,
    canonicalPath,
    fileOperation: false,
  };

  const pending = await service.beginPendingInTransaction(input.tx, admission);

  return { ...admission, useId: pending.id };
}

export async function admitPendingRoot(
  service: ExecutionPathAdmissionService | undefined,
  pending: PendingRootAdmission | undefined,
): Promise<void> {
  if (service === undefined || pending === undefined) return;

  await service.admitExistingPending(pending);
}
