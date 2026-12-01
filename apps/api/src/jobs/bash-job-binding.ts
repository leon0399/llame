import { type ChatJob } from '../db/schema';
import { type ToolContext } from '../tools/types';
import { type BashMachineTarget } from '../tools/bash-target';
import { ChatJobsRepository } from './chat-jobs.repository';

export type InsertBashBindingInput = {
  readonly context: ToolContext;
  readonly machine: BashMachineTarget;
  readonly daemonJobId: string;
  readonly startedAt: Date;
  readonly instanceId: string;
  readonly delivery: 'foreground' | 'background';
  readonly command: string;
  readonly seq: number;
  readonly deadlineAt: Date | undefined;
  readonly runId: string;
  readonly toolCallId: string;
  readonly executionPathUseId: string;
  readonly cwd: string;
};

export function insertBashBinding(
  repository: ChatJobsRepository,
  input: InsertBashBindingInput,
): Promise<ChatJob> {
  return repository.insert({
    chatId: input.context.chatId,
    ownerUserId: input.context.userId,
    kind: 'bash',
    seq: input.seq,
    runId: input.runId,
    toolCallId: input.toolCallId,
    intent: input.context.toolIntent,
    machineName: input.machine.name,
    daemonInstanceId: input.instanceId,
    daemonJobId: input.daemonJobId,
    executionPathUseId: input.executionPathUseId,
    cwd: input.cwd,
    delivery: input.delivery,
    command: input.command,
    startedAt: input.startedAt,
    ...(input.deadlineAt !== undefined && { deadlineAt: input.deadlineAt }),
    outputs: ['stdout', 'stderr'],
    artifactReadable: input.context.artifactReadable === true,
    settings: input.context.jobSettings ?? {
      selector: 'unknown',
      permissionMode: 'default',
    },
  });
}
