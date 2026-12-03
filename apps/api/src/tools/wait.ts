import { z } from 'zod';

import { ChatsRepository } from '../chats/chats-repository';
import { type ChatJob } from '../db/schema';
import { ChatJobsRepository } from '../jobs/chat-jobs.repository';
import { parseJobLocatorText } from '../jobs/job-locator';
import { loadPackagedToolDescription } from '../prompts/tool-descriptions';
import { type Tool, type ToolContext, type ToolResult } from './types';
import { WAIT_SUSPENSION, type WaitRequest } from '../runs/run-wait-suspension';

const waitInputSchema = z.strictObject({
  jobs: z.array(z.string().min(1)).min(1).max(16),
  timeout: z.number().int().min(1).max(3600).optional(),
});

type WaitInput = z.output<typeof waitInputSchema>;

export const waitTool: Tool<WaitInput> = {
  id: 'wait',
  description: loadPackagedToolDescription('wait'),
  classification: 'read_only',
  spill: 'tool',
  inputSchema: waitInputSchema,
  async execute(context: ToolContext, args: WaitInput): Promise<ToolResult> {
    const stopped = stoppedResult(context);

    if (stopped !== undefined) return stopped;

    const parsed = waitInputSchema.safeParse(args);

    if (!parsed.success) return invalidResult();

    const locators = parsed.data.jobs.map(parseJobLocatorText);

    if (
      locators.some(
        (locator) => locator === undefined || locator.output !== undefined,
      )
    ) {
      return invalidResult();
    }

    const rows = await resolveWaitJobs(context, locators);

    const afterLookupStop = stoppedResult(context);

    if (afterLookupStop !== undefined) return afterLookupStop;

    if (!rows) return notFoundResult();

    return requestWait(context, parsed.data, rows);
  },
};

function requestWait(
  context: ToolContext,
  input: WaitInput,
  rows: ReadonlyArray<ChatJob>,
): ToolResult {
  if (!context.toolCallId || !context.onWaitRequested) {
    return {
      status: 'error',
      type: 'no_context',
      message: 'The wait could not be suspended safely.',
    };
  }

  const timeout = input.timeout ?? 3600;

  const request: WaitRequest = {
    toolCallId: context.toolCallId,
    toolInput: input,
    jobIds: rows.map(({ id }) => id),
    deadline: new Date(Date.now() + timeout * 1000).toISOString(),
  };

  const beforeSuspendStop = stoppedResult(context);

  if (beforeSuspendStop !== undefined) return beforeSuspendStop;

  const firstCallId = context.beginWaitCall?.(context.toolCallId);

  if (firstCallId !== undefined) {
    return {
      status: 'error',
      type: 'wait_already_requested',
      message: `This step already has a wait request from tool call ${firstCallId}.`,
    };
  }

  context.onWaitRequested(request);

  return WAIT_SUSPENSION;
}

function resolveWaitJobs(
  context: ToolContext,
  locators: ReadonlyArray<ReturnType<typeof parseJobLocatorText>>,
): Promise<Array<ChatJob> | undefined> {
  return context.tenantDb.runAs(context.userId, async (tx) => {
    if (
      !(await new ChatsRepository(tx).findById(context.chatId, context.userId))
    )
      return;

    const jobs = new ChatJobsRepository(tx);
    const found: Array<ChatJob> = [];

    for (const locator of locators) {
      if (locator === undefined) return;

      const job = await jobs.findByLocator(
        context.chatId,
        context.userId,
        locator.kind,
        locator.seq,
      );

      if (!job) return;

      found.push(job);
    }

    return found;
  });
}

function invalidResult(): ToolResult {
  return {
    status: 'error',
    type: 'invalid_input',
    message: 'The wait arguments are invalid.',
  };
}

function notFoundResult(): ToolResult {
  return {
    status: 'error',
    type: 'not_found',
    message: 'One or more jobs were not found in this Chat.',
  };
}

function cancelledResult(): ToolResult {
  return {
    status: 'error',
    type: 'cancelled',
    message: 'Tool "wait" was cancelled.',
  };
}

function stoppedResult(context: ToolContext): ToolResult | undefined {
  if (context.abortSignal?.aborted) return cancelledResult();

  if (context.timeoutSignal?.aborted) {
    return {
      status: 'error',
      type: 'timeout',
      message: 'Tool "wait" timed out.',
    };
  }

  return undefined;
}
