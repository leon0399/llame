import { Logger } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

import { type TenantRunner, bindOwnerRunner } from '../db/tenant-db.service';
import {
  RESULT_TRUNCATE_CHARS,
  type UnknownRecord,
} from '@workspace/runtime-safety';
import { bashTool } from './bash';
import { nativeGrepTool } from './grep';
import { BASH_SETTLEMENT_GRACE_MS, messageMoveWindow } from './bash-limits';
import { renderToolResultText } from './model-text';
import {
  nativeEditTool,
  nativeReadTool,
  nativeWriteTool,
} from './native-files';
import { previewCall } from './permissions/admit-call';
import { runTool } from './runner';
import { enterWorkspaceTool } from './workspace';
import { prepareToolExecution } from './runner/tool-execution-signals';
import {
  type SshClient,
  type SshResolution,
  type SshResolvedDestination,
} from '../ssh/ssh-client';
import { type Tool, type ToolContext, type ToolResult } from './types';
import { compileToolPermissionMap } from './permissions/compile-permissions';
import { READ_ONLY_REJECTION } from './permissions/messages';
import { type ToolPermissionMap } from './permissions/types';
import { createWorkspaceRootCell } from '../machines/workspace-path';
import { compileTestPermissionPolicy } from '../testing/tool-permission-policy';
import { ArtifactsRepository } from './artifacts/artifacts-repository';

function fakeContext(userId = 'user-A'): ToolContext {
  const tenantDb: TenantRunner = {
    runAs: <T>() =>
      Promise.reject<T>(new Error('tenant DB is not used by the echo tool')),
  };

  return {
    userId,
    chatId: 'chat-1',
    localMachine: 'host-a',
    defaultMachine: 'host-a',
    configuredCredentials: [],
    ownerDb: bindOwnerRunner(tenantDb, userId),
    permissionPolicy: compileTestPermissionPolicy(['echo']),
  };
}

const echoTool: Tool<{ value: string }> = {
  id: 'echo',
  description: 'echoes the input',
  classification: 'read_only',
  inputSchema: z.strictObject({ value: z.string() }),
  execute: (_ctx, { value }) => ({ status: 'success', value }),
};

describe('runTool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fails closed with no reads when identity is absent (D4)', async () => {
    const spy = vi.fn();

    const noIdentityTool: Tool<{ value: string }> = {
      ...echoTool,
      execute: (ctx, args) => {
        spy();

        return echoTool.execute(ctx, args);
      },
    };

    const result = await runTool(noIdentityTool, { value: 'x' }, undefined, 15);
    expect(result).toMatchObject({ status: 'error', type: 'no_context' });

    if (result.status !== 'error') {
      throw new Error('Expected a no-context error result.');
    }

    expect(result.message).toContain('resolvable run owner');
    expect(spy).not.toHaveBeenCalled();
  });

  it('validates input against the tool schema before executing', async () => {
    const result = await runTool(echoTool, { value: 123 }, fakeContext(), 15);
    expect(result).toMatchObject({ status: 'error', type: 'invalid_input' });
  });

  it('executes and returns the structured result on valid input', async () => {
    const result = await runTool(echoTool, { value: 'hi' }, fakeContext(), 15);
    expect(result).toEqual({ status: 'success', value: 'hi' });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 15.001])(
    'defensively refuses an invalid trusted timeout override of %s',
    async (timeoutSeconds) => {
      const execute = vi.fn(() => ({ status: 'success' as const }));

      const result = await runTool(
        { ...echoTool, timeoutSeconds, execute },
        { value: 'hi' },
        fakeContext(),
        15,
      );

      expect(result).toEqual({
        status: 'error',
        type: 'not_available',
        message: 'Tool "echo" is not available.',
      });
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it('fires onValidated once input validation passes, before executing', async () => {
    const onValidated = vi.fn();
    await runTool(echoTool, { value: 'hi' }, fakeContext(), 15, onValidated);
    expect(onValidated).toHaveBeenCalledTimes(1);
  });

  it('never fires onValidated when input validation fails', async () => {
    const onValidated = vi.fn();
    await runTool(echoTool, { value: 123 }, fakeContext(), 15, onValidated);
    expect(onValidated).not.toHaveBeenCalled();
  });

  it('refuses a trusted timeout that AbortSignal cannot represent', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const }));

    const result = await runTool(
      { ...echoTool, timeoutSeconds: 0.0001, execute },
      { value: 'x' },
      fakeContext(),
      15,
    );

    expect(result).toEqual({
      status: 'error',
      type: 'not_available',
      message: 'Tool "echo" is not available.',
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('turns a thrown error into a structured, non-leaking error result', async () => {
    const throwingTool: Tool = {
      ...echoTool,
      execute: () => {
        throw new Error('secret internal detail: db://user:pass@host');
      },
    };

    const result = await runTool(
      throwingTool,
      { value: 'x' },
      fakeContext(),
      15,
    );

    expect(result).toMatchObject({ status: 'error', type: 'execution_failed' });
    expect(JSON.stringify(result)).not.toContain('secret internal detail');
  });

  it('classifies a cooperative rejection caused by the per-call timeout as timeout', async () => {
    const logSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    let executionSignal: AbortSignal | undefined;

    const cooperativeTool: Tool = {
      ...echoTool,
      timeoutSeconds: 0.01,
      execute: ({ abortSignal }) => {
        executionSignal = abortSignal;

        return new Promise((_resolve, reject) => {
          abortSignal?.addEventListener(
            'abort',
            () => reject(new Error('cooperative timeout abort')),
            { once: true },
          );
        });
      },
    };

    const result = await runTool(
      cooperativeTool,
      { value: 'x' },
      fakeContext(),
      15,
    );

    expect(executionSignal?.aborted).toBe(true);
    expect(result).toMatchObject({ status: 'error', type: 'timeout' });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('classifies an MCP timeout after dispatch as outcome_unknown', async () => {
    const id = 'mcp__demo__timeout';

    const tool: Tool = {
      ...echoTool,
      id,
      classification: 'unverified',
      timeoutSeconds: 0.01,
      execute: (context) => {
        context.onMcpDispatchRecorded?.();

        return new Promise<ToolResult>(() => {});
      },
    };

    const result = await runTool(
      tool,
      { value: 'x' },
      {
        ...fakeContext(),
        permissionPolicy: compileTestPermissionPolicy([id]),
      },
      15,
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'outcome_unknown',
      message:
        'The MCP operation may have executed; inspect the current state before retrying. It will not be repeated automatically.',
    });
  });
  it('does not abort the Run when a recorded MCP attempt returns outcome_unknown', async () => {
    const id = 'mcp__demo__replayed';
    const onNativeMutationUnknown = vi.fn();

    const tool: Tool = {
      ...echoTool,
      id,
      classification: 'unverified',
      execute: (context) => {
        context.onMcpDispatchRecorded?.();

        return {
          status: 'error' as const,
          type: 'outcome_unknown' as const,
          message: 'A durable MCP attempt already exists.',
        };
      },
    };

    const result = await runTool(
      tool,
      { value: 'x' },
      {
        ...fakeContext(),
        onNativeMutationUnknown,
        permissionPolicy: compileTestPermissionPolicy([id]),
      },
      15,
    );

    expect(result).toMatchObject({ status: 'error', type: 'outcome_unknown' });
    expect(onNativeMutationUnknown).not.toHaveBeenCalled();
  });

  it('keeps an MCP timeout before dispatch as timeout', async () => {
    const id = 'mcp__demo__pre-dispatch-timeout';

    const tool: Tool = {
      ...echoTool,
      id,
      classification: 'unverified',
      timeoutSeconds: 0.01,
      execute: () => new Promise<ToolResult>(() => {}),
    };

    const result = await runTool(
      tool,
      { value: 'x' },
      {
        ...fakeContext(),
        permissionPolicy: compileTestPermissionPolicy([id]),
      },
      15,
    );

    expect(result).toMatchObject({ status: 'error', type: 'timeout' });
  });

  it('classifies an MCP parent abort after dispatch as outcome_unknown', async () => {
    const id = 'mcp__demo__abort';
    const abort = new AbortController();
    let started!: () => void;

    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });

    const tool: Tool = {
      ...echoTool,
      id,
      classification: 'unverified',
      execute: (context) => {
        context.onMcpDispatchRecorded?.();
        started();

        return new Promise<ToolResult>(() => {});
      },
    };

    const resultPromise = runTool(
      tool,
      { value: 'x' },
      {
        ...fakeContext(),
        abortSignal: abort.signal,
        permissionPolicy: compileTestPermissionPolicy([id]),
      },
      15,
    );

    await startedPromise;
    abort.abort();

    await expect(resultPromise).resolves.toMatchObject({
      status: 'error',
      type: 'outcome_unknown',
      message:
        'The MCP operation may have executed; inspect the current state before retrying. It will not be repeated automatically.',
    });
  });

  it('aborts the Run when a native edit returns outcome_unknown', async () => {
    const onNativeMutationUnknown = vi.fn();
    vi.spyOn(nativeEditTool, 'execute').mockResolvedValue({
      status: 'error',
      type: 'outcome_unknown',
      message: 'Unsettled mutation.',
    });

    const result = await runTool(
      nativeEditTool,
      { path: '/tmp/file', oldText: 'a', newText: 'b' },
      {
        ...fakeContext(),
        onNativeMutationUnknown,
        permissionPolicy: compileTestPermissionPolicy(['edit']),
      },
      15,
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'outcome_unknown',
      message: 'Unsettled mutation.',
    });
    expect(onNativeMutationUnknown).toHaveBeenCalledOnce();
  });

  it('does not abort the Run when a native read returns outcome_unknown', async () => {
    const onNativeMutationUnknown = vi.fn();
    vi.spyOn(nativeReadTool, 'execute').mockResolvedValue({
      status: 'error',
      type: 'outcome_unknown',
      message: 'Unsettled read.',
    });

    const result = await runTool(
      nativeReadTool,
      { path: '/tmp/file' },
      {
        ...fakeContext(),
        onNativeMutationUnknown,
        permissionPolicy: compileTestPermissionPolicy(['read']),
      },
      15,
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'outcome_unknown',
      message: 'Unsettled read.',
    });
    expect(onNativeMutationUnknown).not.toHaveBeenCalled();
  });

  it('keeps a native read parent abort as cancelled rather than outcome_unknown', async () => {
    const onNativeMutationUnknown = vi.fn();
    const abort = new AbortController();
    let started!: () => void;

    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });

    vi.spyOn(nativeReadTool, 'execute').mockImplementation(
      ({ abortSignal }) => {
        started();

        return new Promise((_resolve, reject) => {
          abortSignal?.addEventListener(
            'abort',
            () => reject(new Error('read interrupt')),
            { once: true },
          );
        });
      },
    );

    const resultPromise = runTool(
      nativeReadTool,
      { path: '/tmp/file' },
      {
        ...fakeContext(),
        abortSignal: abort.signal,
        onNativeMutationUnknown,
        permissionPolicy: compileTestPermissionPolicy(['read']),
      },
      15,
    );

    await startedPromise;
    abort.abort();

    await expect(resultPromise).resolves.toMatchObject({
      status: 'error',
      type: 'cancelled',
    });
    expect(onNativeMutationUnknown).not.toHaveBeenCalled();
  });

  it('does not abort the Run when bash returns outcome_unknown', async () => {
    const onNativeMutationUnknown = vi.fn();
    vi.spyOn(bashTool, 'execute').mockResolvedValue({
      status: 'error',
      type: 'outcome_unknown',
      message:
        'Command outcome could not be established; inspect the workspace before retrying. The attempt will not be replayed automatically.',
    });

    const result = await runTool(
      bashTool,
      { command: 'true' },
      {
        ...fakeContext(),
        onNativeMutationUnknown,
        permissionPolicy: compileTestPermissionPolicy(['bash']),
      },
      15,
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'outcome_unknown',
      message:
        'Command outcome could not be established; inspect the workspace before retrying. The attempt will not be replayed automatically.',
    });
    expect(onNativeMutationUnknown).not.toHaveBeenCalled();
  });

  it('does not abort the Run when a native edit fails without outcome_unknown', async () => {
    const onNativeMutationUnknown = vi.fn();
    vi.spyOn(nativeEditTool, 'execute').mockResolvedValue({
      status: 'error',
      type: 'execution_failed',
      message: 'The tool failed to execute.',
    });

    const result = await runTool(
      nativeEditTool,
      { path: '/tmp/file', oldText: 'a', newText: 'b' },
      {
        ...fakeContext(),
        onNativeMutationUnknown,
        permissionPolicy: compileTestPermissionPolicy(['edit']),
      },
      15,
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'execution_failed',
    });
    expect(onNativeMutationUnknown).not.toHaveBeenCalled();
  });

  it('does not abort the Run when a successful native edit carries an unknown-looking type', async () => {
    const onNativeMutationUnknown = vi.fn();
    vi.spyOn(nativeEditTool, 'execute').mockResolvedValue({
      status: 'success',
      type: 'outcome_unknown',
      path: '/tmp/file',
    });

    const result = await runTool(
      nativeEditTool,
      { path: '/tmp/file', oldText: 'a', newText: 'b' },
      {
        ...fakeContext(),
        onNativeMutationUnknown,
        permissionPolicy: compileTestPermissionPolicy(['edit']),
      },
      15,
    );

    expect(result).toMatchObject({ status: 'success' });
    expect(onNativeMutationUnknown).not.toHaveBeenCalled();
  });

  it('aborts the Run when a native edit interrupt settles as outcome_unknown', async () => {
    const onNativeMutationUnknown = vi.fn();
    const abort = new AbortController();
    let started!: () => void;

    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });

    vi.spyOn(nativeEditTool, 'execute').mockImplementation(
      ({ abortSignal }) => {
        started();

        return new Promise((_resolve, reject) => {
          abortSignal?.addEventListener(
            'abort',
            () => reject(new Error('native interrupt')),
            { once: true },
          );
        });
      },
    );

    const resultPromise = runTool(
      nativeEditTool,
      { path: '/tmp/file', oldText: 'a', newText: 'b' },
      {
        ...fakeContext(),
        abortSignal: abort.signal,
        onNativeMutationUnknown,
        permissionPolicy: compileTestPermissionPolicy(['edit']),
      },
      15,
    );

    await startedPromise;
    abort.abort();

    await expect(resultPromise).resolves.toMatchObject({
      status: 'error',
      type: 'outcome_unknown',
      message:
        'The host command or mutation did not settle before interruption. Do not repeat it automatically.',
    });
    expect(onNativeMutationUnknown).toHaveBeenCalledOnce();
  });

  it('classifies a parent run abort as cancelled without logging it as an execution failure', async () => {
    const logSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    const abort = new AbortController();
    let executionStarted!: () => void;

    const started = new Promise<void>((resolve) => {
      executionStarted = resolve;
    });

    let executionSignal: AbortSignal | undefined;

    const cooperativeTool: Tool = {
      ...echoTool,
      execute: ({ abortSignal }) => {
        executionSignal = abortSignal;
        executionStarted();

        return new Promise((_resolve, reject) => {
          abortSignal?.addEventListener(
            'abort',
            () => reject(new Error('cooperative parent abort')),
            { once: true },
          );
        });
      },
    };

    const resultPromise = runTool(
      cooperativeTool,
      { value: 'x' },
      { ...fakeContext(), abortSignal: abort.signal },
      15,
    );

    await started;
    abort.abort();
    const result = await resultPromise;

    expect(executionSignal).not.toBe(abort.signal);
    expect(executionSignal?.aborted).toBe(true);
    expect(result).toMatchObject({ status: 'error', type: 'cancelled' });
    expect(result).not.toMatchObject({ type: 'execution_failed' });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('aborts the call-local move signal when its segment yields', () => {
    const yieldController = new AbortController();

    const prepared = prepareToolExecution(
      bashTool,
      {
        ...fakeContext(),
        yieldSignal: yieldController.signal,
        bashBackgroundAfterSeconds: 5,
      },
      15,
      'promotion',
    );

    yieldController.abort();

    expect(prepared.context.moveSignal?.aborted).toBe(true);
    const window = messageMoveWindow(prepared.context.moveSignal);

    expect(window?.cause).toBe('message');
    expect(prepared.timeoutSignal.aborted).toBe(false);
    expect(window?.deadlineAt).toBeLessThanOrEqual(
      prepared.context.moveDeadlineAt ?? 0,
    );
    prepared.dispose?.();
  });

  it('stops observing segment yields after the execution is disposed', () => {
    const yieldController = new AbortController();

    const prepared = prepareToolExecution(
      bashTool,
      {
        ...fakeContext(),
        yieldSignal: yieldController.signal,
        bashBackgroundAfterSeconds: 5,
      },
      15,
      'promotion',
    );

    prepared.dispose?.();
    yieldController.abort();

    expect(prepared.context.moveSignal?.aborted).toBe(false);
  });

  it('lets a host bash result win when it settles inside the yield grace', async () => {
    vi.useFakeTimers();

    try {
      const yieldController = new AbortController();
      const startedSignal = Promise.withResolvers<void>();

      vi.spyOn(bashTool, 'execute').mockImplementation(({ moveSignal }) => {
        const execution = Promise.withResolvers<ToolResult>();
        startedSignal.resolve();
        moveSignal?.addEventListener(
          'abort',
          () => {
            setTimeout(
              () =>
                execution.resolve({ status: 'success', stdout: 'finished' }),
              100,
            );
          },
          { once: true },
        );

        return execution.promise;
      });

      const resultPromise = runTool(
        bashTool,
        { command: 'sleep 1' },
        {
          ...fakeContext(),
          permissionPolicy: compileTestPermissionPolicy(['bash']),
          yieldSignal: yieldController.signal,
          bashBackgroundAfterSeconds: 5,
        },
        15,
      );

      await startedSignal.promise;
      yieldController.abort();
      await vi.advanceTimersByTimeAsync(100);

      await expect(resultPromise).resolves.toEqual({
        status: 'success',
        stdout: 'finished',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not publish an unknown host bash result while promotion is unresolved', async () => {
    vi.useFakeTimers();

    try {
      const yieldController = new AbortController();
      const startedSignal = Promise.withResolvers<void>();
      const execution = Promise.withResolvers<ToolResult>();

      vi.spyOn(bashTool, 'execute').mockImplementation((context) => {
        startedSignal.resolve();
        context.onHostPromotionStarted?.();

        return execution.promise;
      });

      const resultPromise = runTool(
        bashTool,
        { command: 'sleep 1', async: true },
        {
          ...fakeContext(),
          permissionPolicy: compileTestPermissionPolicy(['bash']),
          yieldSignal: yieldController.signal,
          bashBackgroundAfterSeconds: 5,
        },
        15,
      );

      let settled = false;
      void resultPromise.then(() => {
        settled = true;
      });

      await startedSignal.promise;
      yieldController.abort();
      await vi.advanceTimersByTimeAsync(BASH_SETTLEMENT_GRACE_MS);
      expect(settled).toBe(false);

      execution.resolve({
        status: 'error',
        type: 'outcome_unknown',
        message: 'Promotion receipt was reconciled.',
      });
      await expect(resultPromise).resolves.toMatchObject({
        status: 'error',
        type: 'outcome_unknown',
        message: 'Promotion receipt was reconciled.',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cancel a daemon job when its Run yields', async () => {
    const yieldController = new AbortController();
    const startedSignal = Promise.withResolvers<void>();
    const execution = Promise.withResolvers<ToolResult>();

    vi.spyOn(bashTool, 'execute').mockImplementation(() => {
      startedSignal.resolve();

      return execution.promise;
    });

    const resultPromise = runTool(
      bashTool,
      { command: 'sleep 1', async: true },
      {
        ...fakeContext(),
        permissionPolicy: compileTestPermissionPolicy(['bash']),
        yieldSignal: yieldController.signal,
        bashBackgroundAfterSeconds: 5,
      },
      0.001,
    );

    await startedSignal.promise;
    yieldController.abort();
    execution.resolve({ status: 'success', stdout: 'finished' });
    await expect(resultPromise).resolves.toMatchObject({
      status: 'success',
      stdout: 'finished',
    });
  });

  it('does not apply the bash yield grace to a non-bash cancellation', async () => {
    vi.useFakeTimers();

    try {
      const abort = new AbortController();
      const startedSignal = Promise.withResolvers<void>();

      const hangingTool: Tool = {
        ...echoTool,
        execute: () => {
          startedSignal.resolve();

          return new Promise<ToolResult>(() => {});
        },
      };

      const resultPromise = runTool(
        hangingTool,
        { value: 'x' },
        { ...fakeContext(), abortSignal: abort.signal },
        15,
      );

      let settled = false;
      void resultPromise.then(() => {
        settled = true;
      });

      await startedSignal.promise;
      abort.abort({
        cause: 'message',
        deadlineAt: performance.now() + BASH_SETTLEMENT_GRACE_MS,
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      await expect(resultPromise).resolves.toMatchObject({
        status: 'error',
        type: 'cancelled',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not validate or execute a tool when the parent run is already aborted', async () => {
    const abort = new AbortController();
    abort.abort();
    const execute = vi.fn(() => ({ status: 'success' as const }));
    const onValidated = vi.fn();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

    const result = await runTool(
      { ...echoTool, execute },
      { value: 123 },
      { ...fakeContext(), abortSignal: abort.signal },
      15,
      onValidated,
    );

    expect(result).toMatchObject({ status: 'error', type: 'cancelled' });
    expect(execute).not.toHaveBeenCalled();
    expect(onValidated).not.toHaveBeenCalled();
    expect(timeoutSpy).not.toHaveBeenCalled();
  });

  it('settles a call cancelled during the admission write without dispatching it', async () => {
    // The awaited admission write can outlive a parent abort: the abort lands
    // after `admitToolCall` and before dispatch, so the call must settle as
    // cancelled instead of running an executor after terminalization.
    const abort = new AbortController();
    const execute = vi.fn(() => ({ status: 'success' as const }));

    const recordDecision = vi.fn(() => {
      abort.abort();
    });

    const result = await runTool(
      { ...echoTool, execute },
      { value: 'x' },
      { ...fakeContext(), abortSignal: abort.signal },
      15,
      recordDecision,
    );

    expect(recordDecision).toHaveBeenCalledOnce();
    expect(result).toEqual({
      status: 'error',
      type: 'cancelled',
      message: 'Tool "echo" was cancelled.',
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('uses one shared timeout signal and bounds a tool that ignores it', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    let executionSignal: AbortSignal | undefined;

    const hangingTool: Tool = {
      ...echoTool,
      timeoutSeconds: 0.05,
      execute: ({ abortSignal }) => {
        executionSignal = abortSignal;

        return new Promise(() => {});
      },
    };

    const startedAt = Date.now();

    const result = await runTool(
      hangingTool,
      { value: 'x' },
      fakeContext(),
      15,
    );

    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect(executionSignal).toBe(timeoutSpy.mock.results[0]?.value);
    expect(executionSignal?.aborted).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(result).toMatchObject({ status: 'error', type: 'timeout' });
  });

  it('passes the effective timeout separately from the composed execution signal', async () => {
    let observed: ToolContext | undefined;
    const parentAbort = new AbortController();

    const observingTool: Tool = {
      ...echoTool,
      execute: (context) => {
        observed = context;

        return { status: 'success' };
      },
    };

    await runTool(
      observingTool,
      { value: 'x' },
      { ...fakeContext(), abortSignal: parentAbort.signal },
      0.05,
    );

    expect(observed?.timeoutMs).toBe(50);
    expect(observed?.timeoutSignal).toBeDefined();
    expect(observed?.timeoutSignal).not.toBe(observed?.abortSignal);
  });

  it('truncates an oversized result with a visible marker', async () => {
    const bigTool: Tool = {
      ...echoTool,
      execute: () => ({ status: 'success', blob: 'x'.repeat(20_000) }),
    };

    const result = await runTool(bigTool, { value: 'x' }, fakeContext(), 15);
    expect(result).toMatchObject({ status: 'success', truncated: true });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(
      RESULT_TRUNCATE_CHARS,
    );
    // SAFETY: toMatchObject only asserts at runtime, it doesn't narrow
    // result's static type; `blob` isn't part of ToolResult's declared shape,
    // it's the tool's own passthrough field (#294) — shape preservation is
    // covered in result-truncation.test.ts, this just pins the runner wiring.
    expect((result as UnknownRecord).blob).toEqual(expect.any(String));
  });

  it('stores an oversized head result and names the artifact', async () => {
    const writeDb = drizzle.mock();
    vi.spyOn(ArtifactsRepository.prototype, 'nextSeq').mockResolvedValue(3);
    vi.spyOn(ArtifactsRepository.prototype, 'insertArtifact').mockResolvedValue(
      { id: 'artifact-id', createdAt: new Date('2026-11-02T12:00:00.000Z') },
    );

    const insertParts = vi
      .spyOn(ArtifactsRepository.prototype, 'insertParts')
      .mockResolvedValue(undefined);

    const bigTool: Tool = {
      ...echoTool,
      execute: () => ({ status: 'success', blob: 'x'.repeat(20_000) }),
    };

    const result = await runTool(
      bigTool,
      { value: 'x' },
      {
        ...fakeContext(),
        runId: 'run-1',
        toolCallId: 'call-1',
        artifactReadable: true,
        ownerDb: { run: (write) => Promise.resolve(write(writeDb)) },
      },
      15,
    );

    expect(insertParts).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      status: 'success',
      truncated: true,
      artifact: 'artifact://echo-3',
    });
    // SAFETY: toMatchObject does not narrow; the notice is the tool's own
    // passthrough field (see the truncation test above).
    expect((result as UnknownRecord).truncationNotice).toContain(
      '[full result: artifact://echo-3',
    );
  });

  it('does not cap a tool-shaped spill result', async () => {
    const toolSpill: Tool = {
      ...echoTool,
      spill: 'tool',
      execute: () => ({ status: 'success', blob: 'x'.repeat(20_000) }),
    };

    const result = await runTool(toolSpill, { value: 'x' }, fakeContext(), 15);

    expect(result).not.toMatchObject({ truncated: true });
    expect(JSON.stringify(result).length).toBeGreaterThan(
      RESULT_TRUNCATE_CHARS,
    );
  });

  it('fails closed when truncation receives a malformed oversized projection', async () => {
    const malformedTool: Tool = {
      ...echoTool,
      execute: () => ({
        status: 'success',
        toJSON: () =>
          Array.from({ length: RESULT_TRUNCATE_CHARS }, () => 'malformed'),
      }),
    };

    const result = await runTool(
      malformedTool,
      { value: 'x' },
      fakeContext(),
      15,
    );

    expect(result).toEqual({
      status: 'error',
      type: 'execution_failed',
      message: 'The tool failed to execute.',
    });
  });

  // The `<=` boundary in truncateOversizedResult (result-truncation.ts) —
  // exactly at the cap must survive untouched, one character over must
  // truncate.
  function resultPaddedToJsonLength(targetLength: number): Tool {
    const overhead = JSON.stringify({ status: 'success', value: '' }).length;
    const value = 'x'.repeat(targetLength - overhead);

    return { ...echoTool, execute: () => ({ status: 'success', value }) };
  }

  it('does not truncate a result whose JSON is exactly RESULT_TRUNCATE_CHARS', async () => {
    const tool = resultPaddedToJsonLength(RESULT_TRUNCATE_CHARS);
    const result = await runTool(tool, { value: 'x' }, fakeContext(), 15);
    expect(JSON.stringify(result).length).toBe(RESULT_TRUNCATE_CHARS);
    expect(result).not.toMatchObject({ truncated: true });
  });

  it('truncates a result whose JSON is RESULT_TRUNCATE_CHARS + 1', async () => {
    const tool = resultPaddedToJsonLength(RESULT_TRUNCATE_CHARS + 1);
    const result = await runTool(tool, { value: 'x' }, fakeContext(), 15);
    expect(result).toMatchObject({ status: 'success', truncated: true });
  });

  // The cap measures the rendering, so a self-bounded result that renders to
  // exactly the cap is recorded unchanged.
  it('records a result whose rendering is exactly the cap unchanged', async () => {
    const empty = {
      status: 'success' as const,
      kind: 'file',
      path: 'a.txt',
      content: '',
      truncated: false,
    };

    // The framing the rendered read adds around its content: one newline
    // between the header and the content line.
    const overhead =
      renderToolResultText('read', { ...empty, content: 'x' }).length - 1;

    const content = 'x'.repeat(RESULT_TRUNCATE_CHARS - overhead);

    const readLike: Tool<{ value: string }> = {
      ...echoTool,
      id: 'read',
      execute: () => ({ ...empty, content }),
    };

    const result = await runTool(
      readLike,
      { value: 'x' },
      {
        ...fakeContext(),
        permissionPolicy: compileTestPermissionPolicy(['read']),
      },
      15,
    );

    expect(result).not.toMatchObject({ truncated: true });
    expect(renderToolResultText('read', result).length).toBe(
      RESULT_TRUNCATE_CHARS,
    );
  });

  // The edit header is built from the result's display, so the cap counts the
  // rendering with display attached: a result that renders to exactly the cap
  // in that form is recorded unchanged.
  it('records an edit result whose display-carrying rendering is exactly the cap unchanged', async () => {
    const display = {
      startLine: 161,
      oldText: 'a\nb\nc\nd',
      newText: 'a\nb\nc\nd\ne',
    };

    const editOutput = (content: string) => ({
      status: 'success' as const,
      operation: 'edit' as const,
      path: 'a.tsx',
      replacements: 1 as const,
      content,
      lineCount: 563,
      display,
      truncated: false,
    });

    // The framing the rendering adds around a region: the header line, one
    // newline, and the region itself.
    const overhead = renderToolResultText('edit', editOutput('x')).length - 1;
    const content = 'x'.repeat(RESULT_TRUNCATE_CHARS - overhead);

    const editLike: Tool<{ value: string }> = {
      ...echoTool,
      id: 'edit',
      execute: () => editOutput(content),
    };

    const result = await runTool(
      editLike,
      { value: 'x' },
      {
        ...fakeContext(),
        permissionPolicy: compileTestPermissionPolicy(['edit']),
      },
      15,
    );

    expect(result).not.toMatchObject({ truncated: true });
    expect(result).toEqual(editOutput(content));
    expect(renderToolResultText('edit', result).length).toBe(
      RESULT_TRUNCATE_CHARS,
    );
  });

  it('cuts an oversized JSON rendering with one truncation notice', async () => {
    const bigTool: Tool = {
      ...echoTool,
      execute: () => ({
        status: 'success',
        blob: `<div>${'x'.repeat(20_000)}`,
      }),
    };

    const result = await runTool(bigTool, { value: 'x' }, fakeContext(), 15);
    const text = renderToolResultText('echo', result);

    expect(result).toMatchObject({ status: 'success', truncated: true });
    expect(result).toHaveProperty('truncationNotice', expect.any(String));
    expect(text.length).toBeLessThanOrEqual(RESULT_TRUNCATE_CHARS);
    expect(text.split('"truncationNotice"')).toHaveLength(2);
  });
});

describe('runTool permission gate', () => {
  const policyFor = (map: ToolPermissionMap) =>
    compileToolPermissionMap(map, 'test-policy');

  const contextWith = (map: ToolPermissionMap): ToolContext => ({
    ...fakeContext(),
    permissionPolicy: policyFor(map),
  });

  const contextWithoutPolicy: ToolContext = {
    userId: 'user-A',
    chatId: 'chat-1',
    configuredCredentials: [],
    ownerDb: bindOwnerRunner(
      {
        runAs: () => Promise.reject(new Error('tenant DB is not used')),
      },
      'user-A',
    ),
  };

  const EXPLICIT_REJECT =
    'Tool call rejected before execution by operator permissions. A reject rule matched. Do not retry this call, delegate it to another agent, or change permission settings to bypass the rejection. You may pursue the same goal through other permitted tools in reasonable ways that respect the intent of this denial, but do not misuse a permitted tool to carry out the rejected action. In-run approval is unavailable. Continue with other permitted work; if this action is essential, finish what remains, then stop and explain the blocked step to the user, who can adjust the permission rules.';

  const NO_ALLOW =
    'Tool call rejected before execution by operator permissions. No allow rule permits this call. Do not retry this call, delegate it to another agent, or change permission settings to bypass the rejection. You may pursue the same goal through other permitted tools in reasonable ways that respect the intent of this denial, but do not misuse a permitted tool to carry out the rejected action. In-run approval is unavailable. Continue with other permitted work; if this action is essential, finish what remains, then stop and explain the blocked step to the user, who can adjust the permission rules.';

  const INVALID_FIELD =
    'Tool call rejected before execution by operator permissions. The configured permission rule is incompatible with this tool. Do not retry this call or change permission settings yourself. Report the configuration problem to the user and continue with other permitted work. In-run approval is unavailable.';

  const INPUT_LIMIT =
    'Tool call rejected before execution by operator permissions. The submitted input exceeds the permission inspection limit. Do not retry unchanged or evade a reject by splitting, encoding, switching tools, or delegating. A smaller request may be submitted only as independently permitted work. In-run approval is unavailable; explain any blocked required step to the user.';

  it('admits a grep call once per scope against the projected prefix', async () => {
    const execute = vi.fn(() => ({
      status: 'success' as const,
      results: [],
      complete: true,
    }));

    const grepTool: Tool<{ scopes: Array<string> }> = {
      id: 'grep',
      description: 'searches the scopes it names',
      classification: 'read_only',
      inputSchema: z.strictObject({ scopes: z.array(z.string()).min(1) }),
      admission: nativeGrepTool.admission,
      execute,
    };

    const result = await runTool(
      grepTool,
      { scopes: ['kb://11111111-1111-4111-8111-111111111111/notes/**'] },
      contextWith({
        grep: {
          allow: [
            {
              field: 'scopes',
              literal: 'kb://11111111-1111-4111-8111-111111111111/notes/',
            },
          ],
        },
      }),
      5,
    );

    expect(result).toEqual({ status: 'success', results: [], complete: true });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('refuses an unsearchable grep scope before recording a decision', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const }));

    const grepTool: Tool<{ scopes: Array<string> }> = {
      id: 'grep',
      description: 'searches the scopes it names',
      classification: 'read_only',
      inputSchema: z.strictObject({ scopes: z.array(z.string()).min(1) }),
      admission: nativeGrepTool.admission,
      execute,
    };

    const admitted = vi.fn();

    const result = await runTool(
      grepTool,
      { scopes: ['https://example.test/docs'] },
      // Rejecting every grep call: policy would answer `permission_denied`.
      contextWith({ grep: { reject: true } }),
      5,
      admitted,
    );

    expect(result).toEqual({
      status: 'error',
      type: 'invalid_path',
      message: 'A web locator is fetched, not searched; read one page instead.',
    });
    expect(admitted).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses an unsupported glob operator in a host scope before recording a decision', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const }));

    const grepTool: Tool<{ scopes: Array<string> }> = {
      id: 'grep',
      description: 'searches the scopes it names',
      classification: 'read_only',
      inputSchema: z.strictObject({ scopes: z.array(z.string()).min(1) }),
      admission: nativeGrepTool.admission,
      execute,
    };

    const admitted = vi.fn();

    const result = await runTool(
      grepTool,
      { scopes: ['/repo/{a,b}'] },
      // Rejecting every grep call: policy would answer `permission_denied`.
      contextWith({ grep: { reject: true } }),
      5,
      admitted,
    );

    expect(result).toEqual({
      status: 'error',
      type: 'invalid_path',
      message:
        'The glob operator `{` is not supported; write `*`, `**`, and `?` instead.',
    });
    expect(admitted).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('fails closed when no trusted policy is supplied', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const, value: 'x' }));
    const tool: Tool = { ...echoTool, execute };
    const result = await runTool(tool, { value: 'x' }, contextWithoutPolicy, 5);
    expect(result).toEqual({
      status: 'error',
      type: 'permission_denied',
      message: NO_ALLOW,
    });
    expect(execute).not.toHaveBeenCalled();
  });
  it('executes a write-capable MCP tool when its permission group allows it', async () => {
    const execute = vi.fn(() => ({
      status: 'success' as const,
      value: 'sent',
    }));

    const mcpTool: Tool = {
      ...echoTool,
      id: 'mcp__demo__write',
      classification: 'unverified',
      execute,
    };

    const result = await runTool(
      mcpTool,
      { value: 'x' },
      contextWith({ mcp__demo__write: { allow: true } }),
      5,
    );

    expect(result).toEqual({ status: 'success', value: 'sent' });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('rejects an MCP tool without a permission group as canonical no_allow', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const }));

    const mcpTool: Tool = {
      ...echoTool,
      id: 'mcp__demo__write',
      classification: 'unverified',
      execute,
    };

    const result = await runTool(mcpTool, { value: 'x' }, contextWith({}), 5);

    expect(result).toEqual({
      status: 'error',
      type: 'permission_denied',
      message: NO_ALLOW,
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not invoke the executor for a rejected call', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const, value: 'x' }));
    const tool: Tool = { ...echoTool, execute };

    const result = await runTool(
      tool,
      { value: 'blocked' },
      contextWith({
        echo: { allow: true, reject: [{ field: 'value', literal: 'blocked' }] },
      }),
      5,
    );

    expect(result).toMatchObject({ type: 'permission_denied' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('admits a rejected call under bypass and records the process decision', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const, value: 'x' }));
    const decisions: Array<unknown> = [];

    const result = await runTool(
      { ...echoTool, execute },
      { value: 'blocked' },
      {
        ...contextWith({
          echo: {
            allow: true,
            reject: [{ field: 'value', literal: 'blocked' }],
          },
        }),
        permissionMode: 'bypass' as const,
      },
      5,
      (decision) => {
        decisions.push(decision);
      },
    );

    expect(result).toEqual({ status: 'success', value: 'x' });
    expect(execute).toHaveBeenCalledOnce();
    expect(decisions).toEqual([
      {
        policyId: 'test-policy',
        decision: 'allow',
        reason: 'permission_mode_bypass',
        reference: null,
      },
    ]);
  });

  it('matches submitted values, not schema defaults', async () => {
    const tool: Tool = {
      ...echoTool,
      inputSchema: z.strictObject({ value: z.string().default('default') }),
    };

    const result = await runTool(
      tool,
      {},
      contextWith({
        echo: { allow: true, reject: [{ field: 'value', literal: 'default' }] },
      }),
      5,
    );

    expect(result).toMatchObject({ status: 'success' });
  });

  it('matches submitted values, not transform output', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const }));

    const tool: Tool = {
      ...echoTool,
      inputSchema: z.strictObject({
        value: z.string().transform((value) => value.toUpperCase()),
      }),
      execute,
    };

    const result = await runTool(
      tool,
      { value: 'x' },
      contextWith({
        echo: { allow: true, reject: [{ field: 'value', literal: 'x' }] },
      }),
      5,
    );

    expect(result).toMatchObject({ type: 'permission_denied' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('fires the admission callback with the decision before dispatch', async () => {
    const order: Array<string> = [];

    const tool: Tool = {
      ...echoTool,
      execute: () => {
        order.push('execute');

        return { status: 'success' as const };
      },
    };

    await runTool(
      tool,
      { value: 'x' },
      {
        ...fakeContext(),
        permissionPolicy: compileTestPermissionPolicy(['echo']),
      },
      5,
      (decision) => {
        order.push(`admitted:${decision.decision}`);
      },
    );
    expect(order).toEqual(['admitted:allow', 'execute']);
  });

  const messageCases: Array<{
    name: string;
    message: string;
    tool: Tool;
    args: UnknownRecord;
    map: ToolPermissionMap;
  }> = [
    {
      name: 'explicit_reject',
      message: EXPLICIT_REJECT,
      tool: echoTool,
      args: { value: 'blocked' },
      map: {
        echo: {
          allow: true,
          reject: [{ field: 'value', literal: 'blocked' }],
        },
      },
    },
    {
      name: 'no_allow',
      message: NO_ALLOW,
      tool: echoTool,
      args: { value: 'x' },
      map: {
        echo: { allow: [{ field: 'value', literal: 'never' }] },
      },
    },
    {
      name: 'invalid_field',
      message: INVALID_FIELD,
      tool: {
        ...echoTool,
        id: 'mcp__demo__lookup',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
        },
      },
      args: { query: 'x' },
      map: {
        mcp__demo__lookup: {
          allow: [{ field: 'url', literal: 'x' }],
        },
      },
    },
    {
      name: 'input_limit',
      message: INPUT_LIMIT,
      tool: echoTool,
      args: { value: 'y'.repeat(1024 * 1024 + 1) },
      map: {
        echo: { allow: true, reject: [{ allFields: true, literal: 'X' }] },
      },
    },
  ];

  it.each(messageCases)(
    'uses the fixed message for $name',
    async ({ message, tool, args, map }) => {
      const result = await runTool(tool, args, contextWith(map), 5);
      expect(result).toEqual({
        status: 'error',
        type: 'permission_denied',
        message,
      });
    },
  );

  const pathTool: Tool<{ path: string }> = {
    id: 'read',
    description: 'reads a locator',
    classification: 'read_only',
    admission: { path: 'read' },
    inputSchema: z.strictObject({ path: z.string() }),
    execute: (_ctx, { path }) => ({ status: 'success', path }),
  };

  describe('canonical read permission', () => {
    async function runCanonicalRead(
      input: {
        readonly path?: string;
        readonly canonicalPath?: string;
        readonly permissionMap?: ToolPermissionMap;
        readonly permissionMode?: ToolContext['permissionMode'];
      } = {},
    ) {
      const execute = vi.fn(
        (_context: ToolContext, { path }: { path: string }) => ({
          status: 'success' as const,
          path,
        }),
      );

      const decisions: Array<unknown> = [];

      const onDerivedDecision: NonNullable<ToolContext['onDerivedDecision']> = (
        decision,
      ) => decisions.push(decision);

      const context = {
        ...contextWith(input.permissionMap ?? { read: { allow: true } }),
        onDerivedDecision,
      };

      if (input.canonicalPath !== undefined) {
        context.canonicalReadPath = input.canonicalPath;
      }

      if (input.permissionMode !== undefined) {
        context.permissionMode = input.permissionMode;
      }

      const result = await runTool(
        { ...pathTool, execute },
        { path: input.path ?? '/tmp/submitted.md:raw:1-2' },
        context,
        5,
      );

      return { result, execute, decisions };
    }

    it('rejects an allowed submitted path when the canonical path is rejected', async () => {
      const canonicalPath = '/tmp/canonical.md';

      const { result, execute, decisions } = await runCanonicalRead({
        canonicalPath,
        permissionMap: {
          read: {
            allow: true,
            reject: [{ field: 'path', literal: canonicalPath }],
          },
        },
      });

      expect(result).toMatchObject({
        status: 'error',
        type: 'permission_denied',
      });
      expect(execute).not.toHaveBeenCalled();
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({
        kind: 'canonical',
        url: canonicalPath,
        decision: { decision: 'reject', reason: 'explicit_reject' },
      });
    });

    it('rejects a canonical target under a field reject spelled as a bare path', async () => {
      const canonicalPath = 'machine://host-a/home/u/.ssh/id_rsa';

      const { result, execute } = await runCanonicalRead({
        path: 'machine://host-a/tmp/notes.md',
        canonicalPath,
        permissionMap: {
          read: {
            allow: [{ field: 'path', regex: '^machine://host-a/' }],
            reject: [{ field: 'path', regex: String.raw`^\/home\/u\/\.ssh\/` }],
          },
        },
      });

      expect(result).toMatchObject({
        status: 'error',
        type: 'permission_denied',
      });
      expect(execute).not.toHaveBeenCalled();
    });

    it('rejects a canonical target under an all-fields reject spelled as a bare path', async () => {
      const canonicalPath = 'machine://host-a/home/u/.ssh/id_rsa';

      const { result, execute } = await runCanonicalRead({
        path: 'machine://host-a/tmp/notes.md',
        canonicalPath,
        permissionMap: {
          read: {
            allow: [{ field: 'path', regex: '^machine://host-a/' }],
            reject: [{ allFields: true, regex: '^/home/u/\\.ssh/' }],
          },
        },
      });

      expect(result).toMatchObject({
        status: 'error',
        type: 'permission_denied',
      });
      expect(execute).not.toHaveBeenCalled();
    });

    it('reports a canonical allow and proceeds', async () => {
      const canonicalPath = '/tmp/canonical.md';

      const { result, execute, decisions } = await runCanonicalRead({
        canonicalPath,
      });

      expect(result).toMatchObject({ status: 'success' });
      expect(execute).toHaveBeenCalledOnce();
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({
        kind: 'canonical',
        url: canonicalPath,
        decision: { decision: 'allow', reason: 'matched_allow' },
      });
    });

    it('does not report an equal canonical path', async () => {
      const canonicalPath = 'machine://host-a/tmp/canonical.md';

      const { result, execute, decisions } = await runCanonicalRead({
        path: `${canonicalPath}:raw:1-2`,
        canonicalPath,
      });

      expect(result).toMatchObject({ status: 'success' });
      expect(execute).toHaveBeenCalledOnce();
      expect(decisions).toEqual([]);
    });

    it('reports a bypassed canonical path and proceeds', async () => {
      const canonicalPath = '/tmp/canonical.md';

      const { result, execute, decisions } = await runCanonicalRead({
        canonicalPath,
        permissionMap: {
          read: {
            allow: true,
            reject: true,
          },
        },
        permissionMode: 'bypass',
      });

      expect(result).toMatchObject({ status: 'success' });
      expect(execute).toHaveBeenCalledOnce();
      expect(decisions).toEqual([
        {
          kind: 'canonical',
          url: canonicalPath,
          decision: {
            policyId: 'test-policy',
            decision: 'allow',
            reason: 'permission_mode_bypass',
            reference: null,
          },
        },
      ]);
    });

    it('keeps behavior unchanged without a canonical path', async () => {
      const { result, execute, decisions } = await runCanonicalRead({
        path: '/tmp/submitted.md',
      });

      expect(result).toMatchObject({ status: 'success' });
      expect(execute).toHaveBeenCalledOnce();
      expect(decisions).toEqual([]);
    });
  });

  describe('previewCall', () => {
    it.each([
      {
        name: 'an allowed read',
        expected: true,
        args: { path: '/tmp/allowed.md' },
        context: () => contextWith({ read: { allow: true } }),
      },
      {
        name: 'a rejected path',
        expected: false,
        args: { path: '/tmp/blocked.md' },
        context: () =>
          contextWith({
            read: {
              allow: true,
              reject: [{ field: 'path', literal: '/tmp/blocked.md' }],
            },
          }),
      },
      {
        name: 'no permission policy',
        expected: false,
        args: { path: '/tmp/allowed.md' },
        context: () => contextWithoutPolicy,
      },
      {
        name: 'bypass mode',
        expected: true,
        args: { path: '/tmp/blocked.md' },
        context: () => ({
          ...contextWith({
            read: {
              allow: true,
              reject: [{ field: 'path', literal: '/tmp/blocked.md' }],
            },
          }),
          permissionMode: 'bypass' as const,
        }),
      },
    ])('returns $expected for $name', ({ args, expected, context }) => {
      expect(previewCall(nativeReadTool, args, context())).toBe(expected);
    });
    it('does not execute or record while previewing', () => {
      const execute = vi.spyOn(nativeReadTool, 'execute');
      const onDerivedDecision = vi.fn();

      const context = {
        ...contextWith({ read: { allow: true } }),
        onDerivedDecision,
      };

      expect(
        previewCall(nativeReadTool, { path: '/tmp/allowed.md' }, context),
      ).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(onDerivedDecision).not.toHaveBeenCalled();
    });

    it('refuses a call the tool can never serve, as admission does', async () => {
      const refusing: Tool<{ path: string }> = {
        ...nativeReadTool,
        admission: {
          path: 'read',
          refuse: ({ path }) =>
            path === '/tmp/unservable.md'
              ? { status: 'error', type: 'invalid_input', message: 'no' }
              : undefined,
        },
      };

      const context = contextWith({ read: { allow: true } });

      expect(previewCall(refusing, { path: '/tmp/ok.md' }, context)).toBe(true);
      expect(
        previewCall(refusing, { path: '/tmp/unservable.md' }, context),
      ).toBe(false);
      await expect(
        runTool(refusing, { path: '/tmp/unservable.md' }, context, 5),
      ).resolves.toMatchObject({ type: 'invalid_input' });
    });
  });

  it('matches a relative native path only after Workspace projection', async () => {
    const result = await runTool(
      nativeReadTool,
      { path: '../../.ssh/id_ed25519' },
      {
        ...contextWith({
          read: {
            allow: true,
            reject: [
              {
                field: 'path',
                regex: '^/home/operator/\\.ssh(?:/|$)',
              },
            ],
          },
        }),
        workspaceRoot: createWorkspaceRootCell(
          '/home/operator/project/subdirectory',
        ),
      },
      5,
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'permission_denied',
    });
  });

  it('matches a Workspace-relative read without its selector', async () => {
    const result = await runTool(
      pathTool,
      { path: 'secret.md:1-5' },
      {
        ...contextWith({
          read: {
            allow: [
              { field: 'path', regex: '^machine://host-a/work/project/' },
            ],
            reject: [
              {
                field: 'path',
                regex: '^machine://host-a/work/project/secret\\.md$',
              },
            ],
          },
        }),
        defaultMachine: 'host-a',
        workspaceRoot: createWorkspaceRootCell('machine://host-a/work/project'),
      },
      5,
    );

    expect(result).toMatchObject({ type: 'permission_denied' });
    // The executor still receives the submitted spelling.
    expect(
      await runTool(
        pathTool,
        { path: 'notes.md:1-5' },
        {
          ...contextWith({
            read: {
              allow: [
                { field: 'path', regex: '^machine://host-a/work/project/' },
              ],
            },
          }),
          defaultMachine: 'host-a',
          workspaceRoot: createWorkspaceRootCell(
            'machine://host-a/work/project',
          ),
        },
        5,
      ),
    ).toMatchObject({ status: 'success', path: 'notes.md:1-5' });
  });

  it('matches no read against a clause written with a selector spelling', async () => {
    // The submitted-text reject pass strips the selector before matching.
    const context = contextWith({
      read: {
        allow: true,
        reject: [{ field: 'path', literal: ':raw' }],
      },
    });

    expect(
      await runTool(pathTool, { path: '/srv/app/config.json:raw' }, context, 5),
    ).toMatchObject({ status: 'success' });
    expect(
      await runTool(
        pathTool,
        { path: 'https://example.test/guide:raw#fragment' },
        context,
        5,
      ),
    ).toMatchObject({ status: 'success' });
  });
  it('rejects encoded selectors in valid file aliases on submitted text', async () => {
    const cases = [
      {
        path: 'file:///srv/private/secret%3Araw',
        regex: '^file:///srv/private/secret$',
      },
      {
        path: 'file:///srv/private/secret%3A1%2D5',
        regex: '^file:///srv/private/secret$',
      },
      {
        path: 'file:/srv/private/secret%3Araw',
        regex: '^file:/srv/private/secret$',
      },
      {
        path: 'file://localhost/srv/private/secret%3Araw',
        regex: '^file://localhost/srv/private/secret$',
      },
    ] as const;

    for (const { path, regex } of cases) {
      expect(
        await runTool(
          pathTool,
          { path },
          contextWith({
            read: { allow: true, reject: [{ field: 'path', regex }] },
          }),
          5,
        ),
      ).toMatchObject({ type: 'permission_denied', message: EXPLICIT_REJECT });
    }
  });

  it('applies encoded file alias selector removal to all-fields rejects', async () => {
    expect(
      await runTool(
        pathTool,
        { path: 'file:///srv/private/secret%3A1%2D5' },
        contextWith({
          read: {
            allow: true,
            reject: [
              { allFields: true, regex: '^file:///srv/private/secret$' },
            ],
          },
        }),
        5,
      ),
    ).toMatchObject({ type: 'permission_denied', message: EXPLICIT_REJECT });
  });

  it('refuses an anchored web reject for a read selector', async () => {
    // A wiki page name ends in a colon, so the selector is split off the text
    // the clause was written against instead of hiding behind that colon.
    const context = contextWith({
      read: {
        allow: true,
        reject: [
          {
            field: 'path',
            regex: '^https://en\\.wikipedia\\.org/wiki/Talk:Foo$',
          },
        ],
      },
    });

    expect(
      await runTool(
        pathTool,
        { path: 'https://en.wikipedia.org/wiki/Talk:Foo:raw' },
        context,
        5,
      ),
    ).toMatchObject({ type: 'permission_denied' });
  });

  it('matches an omitted Bash cwd as the entered Workspace root', async () => {
    const result = await runTool(
      bashTool,
      { command: 'git status' },
      {
        ...contextWith({
          bash: {
            allow: true,
            reject: [
              {
                field: 'cwd',
                regex: '^/home/operator/project$',
              },
            ],
          },
        }),
        workspaceRoot: createWorkspaceRootCell('/home/operator/project'),
      },
      5,
    );

    expect(result).toEqual({
      status: 'error',
      type: 'permission_denied',
      message: EXPLICIT_REJECT,
    });
  });
  it('keeps Bash command matching on the submitted shell text', async () => {
    const result = await runTool(
      bashTool,
      { command: 'git push', cwd: 'nested' },
      {
        ...contextWith({
          bash: {
            allow: true,
            reject: [{ field: 'command', regex: '^git push$' }],
          },
        }),
        workspaceRoot: createWorkspaceRootCell('/home/operator/project'),
      },
      5,
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'permission_denied',
    });
  });

  it('uses the root committed before the current model step', async () => {
    const root = createWorkspaceRootCell('/work/old');
    root.commit('/work/new');
    vi.spyOn(nativeReadTool, 'execute').mockResolvedValue({
      status: 'success',
    });
    const admitted = vi.fn();

    const result = await runTool(
      nativeReadTool,
      { path: 'f' },
      {
        ...contextWith({
          read: {
            allow: [{ field: 'path', literal: '/work/old/f' }],
          },
        }),
        workspaceRoot: root,
      },
      5,
      admitted,
    );

    expect(result).toEqual({ status: 'success' });
    expect(admitted).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'allow' }),
    );
    expect(root.current()).toBe('/work/old');
    root.beginStep();
    expect(root.current()).toBe('/work/new');
  });

  it('rejects a spelling written to miss a reject clause', async () => {
    // The request will go to `https://grokipedia.com/page`, so a reject
    // written for that host must catch every spelling of it: the encoded
    // host, the uppercase host, the default port, and the root dot all
    // normalize to the rejected text, and the submitted text is matched too.
    const map: ToolPermissionMap = {
      read: {
        allow: true,
        reject: [{ field: 'path', regex: '^https://grokipedia\\.com/' }],
      },
    };

    for (const path of [
      'https://grokipedia.com/page',
      'https://g%72okipedia.com/page',
      'https://GROKIPEDIA.com/page',
      'https://grokipedia.com:443/page',
      'https://grokipedia.com./page',
      'https://grokipedia.com/page#top',
    ]) {
      expect(await runTool(pathTool, { path }, contextWith(map), 5)).toEqual({
        status: 'error',
        type: 'permission_denied',
        message: EXPLICIT_REJECT,
      });
    }
  });

  it.each([
    ['artifact://grep-1', 'ARTIFACT://grep-1'],
    ['artifact://grep-1', 'Artifact://grep-1:5-10'],
    [
      'media://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f',
      'MEDIA://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f',
    ],
    ['ssh://box/etc/hostname', 'SSH://box/etc/hostname'],
  ])(
    'matches a reject written for %s against the lower-case scheme of %s',
    async (rejected, path) => {
      const map: ToolPermissionMap = {
        read: { allow: true, reject: [{ field: 'path', literal: rejected }] },
      };

      expect(await runTool(pathTool, { path }, contextWith(map), 5)).toEqual({
        status: 'error',
        type: 'permission_denied',
        message: EXPLICIT_REJECT,
      });
    },
  );

  it('rejects on the submitted spelling even when the request would not', async () => {
    // An operator may reject the encoded spelling itself. Matching only the
    // normalized text would let it through, so both texts are judged.
    const map: ToolPermissionMap = {
      read: { allow: true, reject: [{ field: 'path', literal: '%72' }] },
    };

    expect(
      await runTool(
        pathTool,
        { path: 'https://g%72okipedia.com/page' },
        contextWith(map),
        5,
      ),
    ).toMatchObject({ type: 'permission_denied', message: EXPLICIT_REJECT });
  });

  it('allows a normalizable spelling of an allowed resource', async () => {
    // The allow names the resource, and the two texts are one resource, so
    // the call that will request the allowed URL is admitted rather than
    // dead-ended on a spelling the operator did not enumerate.
    const map: ToolPermissionMap = {
      read: { allow: [{ field: 'path', regex: '^https://example\\.test/' }] },
    };

    expect(
      await runTool(
        pathTool,
        { path: 'https://EXAMPLE.test/guide:1-5' },
        contextWith(map),
        5,
      ),
    ).toMatchObject({ status: 'success' });
    expect(
      await runTool(
        pathTool,
        { path: 'https://other.test/guide' },
        contextWith(map),
        5,
      ),
    ).toMatchObject({ type: 'permission_denied', message: NO_ALLOW });
  });
  it('refuses a native reject written against the submitted relative spelling', async () => {
    // Design D7: a reject that matches the submitted text still refuses, even
    // when an allow is decided on the canonical locator.
    vi.spyOn(nativeReadTool, 'execute').mockResolvedValue({
      status: 'success',
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'src/app.ts' },
      {
        ...contextWith({
          read: {
            allow: true,
            reject: [{ field: 'path', regex: '^src/app\\.ts$' }],
          },
        }),
        defaultMachine: 'host-a',
        workspaceRoot: createWorkspaceRootCell('/home/operator/project'),
      },
      5,
    );

    expect(result).toEqual({
      status: 'error',
      type: 'permission_denied',
      message: EXPLICIT_REJECT,
    });
  });

  it('preserves an absolute native path with duplicate leading separators', async () => {
    vi.spyOn(nativeReadTool, 'execute').mockResolvedValue({
      status: 'success',
    });

    const result = await runTool(
      nativeReadTool,
      { path: '//host/file' },
      {
        ...contextWith({
          read: {
            allow: [{ field: 'path', literal: '//host/file' }],
          },
        }),
        workspaceRoot: createWorkspaceRootCell('/home/operator/project'),
      },
      5,
    );

    expect(result).toEqual({ status: 'success' });
  });

  it('does not add a Workspace cwd field to a non-Bash tool', async () => {
    const root = '/home/operator/project';

    const result = await runTool(
      echoTool,
      { value: 'x' },
      {
        ...contextWith({
          echo: {
            allow: true,
            reject: [{ field: 'cwd', literal: root }],
          },
        }),
        workspaceRoot: createWorkspaceRootCell(root),
      },
      5,
    );

    expect(result).toEqual({ status: 'success', value: 'x' });
  });

  it('refuses a Bash cwd reject written against the submitted spelling', async () => {
    // Design D7 judges the submitted cwd, the projected Machine path, and the
    // canonical locator; a reject on any of them refuses.
    vi.spyOn(bashTool, 'execute').mockResolvedValue({ status: 'success' });

    const result = await runTool(
      bashTool,
      { command: 'printf hi', cwd: '.' },
      {
        ...contextWith({
          bash: {
            allow: true,
            reject: [{ field: 'cwd', literal: '.' }],
          },
        }),
        defaultMachine: 'host-a',
        workspaceRoot: createWorkspaceRootCell('/tmp'),
      },
      5,
    );

    expect(result).toEqual({
      status: 'error',
      type: 'permission_denied',
      message: EXPLICIT_REJECT,
    });
  });

  it('does not Workspace-project an impostor native tool before matching rejects', async () => {
    const result = await runTool(
      pathTool,
      { path: 'src/app.ts' },
      {
        ...contextWith({
          read: {
            allow: true,
            reject: [{ field: 'path', regex: '^src/app\\.ts$' }],
          },
        }),
        workspaceRoot: createWorkspaceRootCell('/home/operator/project'),
      },
      5,
    );

    expect(result).toEqual({
      status: 'error',
      type: 'permission_denied',
      message: EXPLICIT_REJECT,
    });
  });
  it('reports the tool id in invalid schema argument errors', async () => {
    const result = await runTool(
      echoTool,
      { value: 42 },
      contextWith({ echo: { allow: true } }),
      5,
    );

    expect(result).toEqual({
      status: 'error',
      type: 'invalid_input',
      message: 'Invalid arguments for tool "echo".',
    });
  });
});

describe('Workspace argument projection for permissions', () => {
  it('keeps a bare-path reject effective on a mapped Machine read', () => {
    const context: ToolContext = {
      ...fakeContext(),
      permissionPolicy: compileToolPermissionMap(
        {
          read: {
            allow: true,
            reject: [{ field: 'path', regex: '^/srv/app/' }],
          },
        },
        'projection-policy',
      ),
      workspaceRoot: createWorkspaceRootCell('machine://devl/srv/app'),
    };

    // The allow is decided on the canonical locator, but the reject still
    // matches the decoded Machine path, so no spelling can evade it.
    expect(
      previewCall(nativeReadTool, { path: '/srv/app/notes.md' }, context),
    ).toBe(false);
  });

  it('admits a mapped Machine read only through a canonical allow', () => {
    const context: ToolContext = {
      ...fakeContext(),
      permissionPolicy: compileToolPermissionMap(
        {
          read: {
            allow: [{ field: 'path', regex: '^machine://devl/srv/app/notes' }],
          },
        },
        'projection-policy',
      ),
      workspaceRoot: createWorkspaceRootCell('machine://devl/srv/app'),
    };

    expect(
      previewCall(nativeReadTool, { path: '/srv/app/notes.md' }, context),
    ).toBe(true);
  });

  it('matches a reject against the submitted spelling of a scheme path', () => {
    const context: ToolContext = {
      ...fakeContext(),
      permissionPolicy: compileToolPermissionMap(
        { read: { allow: true, reject: [{ field: 'path', regex: '^KB://' }] } },
        'projection-policy',
      ),
      workspaceRoot: createWorkspaceRootCell('machine://devl/srv/app'),
    };

    expect(
      previewCall(nativeReadTool, { path: 'KB://Notes/a.md' }, context),
    ).toBe(false);
  });

  it('matches a reject against the submitted spelling without a root', () => {
    const context: ToolContext = {
      ...fakeContext(),
      permissionPolicy: compileToolPermissionMap(
        { read: { allow: true, reject: [{ field: 'path', regex: '^KB://' }] } },
        'projection-policy',
      ),
    };

    expect(
      previewCall(nativeReadTool, { path: 'KB://Notes/a.md' }, context),
    ).toBe(false);
  });

  it('keeps a bare-path reject effective on a mapped Machine cwd', () => {
    const context: ToolContext = {
      ...fakeContext(),
      permissionPolicy: compileToolPermissionMap(
        {
          bash: {
            allow: true,
            reject: [{ field: 'cwd', regex: '^/srv/app/' }],
          },
        },
        'projection-policy',
      ),
      workspaceRoot: createWorkspaceRootCell('machine://devl/srv/app'),
    };

    expect(
      previewCall(bashTool, { command: 'pwd', cwd: '/srv/app/src' }, context),
    ).toBe(false);
  });
});

describe('canonical locator policy', () => {
  const contextFor = (map: ToolPermissionMap): ToolContext => ({
    ...fakeContext(),
    permissionPolicy: compileToolPermissionMap(map, 'canonical-policy'),
  });

  it('refuses a bare /etc reject in every spelling of the path', () => {
    const context = contextFor({
      read: { allow: true, reject: [{ field: 'path', regex: '^/etc/' }] },
    });

    for (const path of [
      '/etc/passwd',
      'file:///etc/passwd',
      'machine://host-a/etc/passwd',
    ]) {
      expect(previewCall(nativeReadTool, { path }, context)).toBe(false);
    }
  });

  it('admits a bare /home path through a canonical allow on the current Machine', () => {
    const context = contextFor({
      read: { allow: [{ field: 'path', regex: '^machine://host-a/home/' }] },
    });

    expect(previewCall(nativeReadTool, { path: '/home/x' }, context)).toBe(
      true,
    );
  });

  it('does not admit a bare /home path through another Machine’s allow', () => {
    const context = contextFor({
      read: { allow: [{ field: 'path', regex: '^machine://gpu/home/' }] },
    });

    expect(previewCall(nativeReadTool, { path: '/home/x' }, context)).toBe(
      false,
    );
  });

  it('projects an omitted bash cwd to the Workspace root locator', () => {
    const context: ToolContext = {
      ...contextFor({
        bash: {
          allow: [
            {
              field: 'cwd',
              regex: '^machine://host-a/home/operator/project$',
            },
          ],
        },
      }),
      workspaceRoot: createWorkspaceRootCell(
        'machine://host-a/home/operator/project',
      ),
    };

    expect(previewCall(bashTool, { command: 'pwd' }, context)).toBe(true);
  });
});

describe('runTool read-only ceiling', () => {
  const RESOLVED: SshResolvedDestination = {
    user: 'box',
    host: 'box',
    port: 22,
  };

  function fakeSsh(
    resolution: SshResolution = {
      outcome: 'resolved',
      destination: RESOLVED,
    },
  ) {
    const resolve = vi.fn<SshClient['resolve']>(() =>
      Promise.resolve(resolution),
    );

    const client: SshClient = {
      resolve,
      run: vi.fn<SshClient['run']>(() =>
        Promise.resolve({
          outcome: 'failed',
          reason: 'client_missing',
          diagnostic: 'ssh is not installed',
        }),
      ),
      sshConfigText: () => undefined,
      dispose: () => undefined,
    };

    return { client, resolve };
  }

  /** A permissive trusted policy: every call the ceiling admits is allowed. */
  function readOnlyContext(overrides: Partial<ToolContext> = {}): ToolContext {
    return {
      ...fakeContext(),
      permissionPolicy: compileTestPermissionPolicy([
        'bash',
        'edit',
        'write',
        'read',
        'grep',
        'enter_workspace',
        'exit_workspace',
        'mcp__demo__write',
        'echo',
      ]),
      permissionMode: 'read-only',
      ...overrides,
      configuredCredentials: overrides.configuredCredentials ?? [],
    };
  }

  const denied = (reason = READ_ONLY_REJECTION) => ({
    status: 'error',
    type: 'permission_denied',
    message: reason,
  });

  it.each([
    ['bash', bashTool, { command: 'echo hi' }],
    ['edit', nativeEditTool, { path: '/tmp/x', oldText: 'a', newText: 'b' }],
    ['write', nativeWriteTool, { path: '/tmp/x', content: 'hi' }],
  ] as const)(
    'rejects %s even when the operator policy allows it',
    async (_id, tool, args) => {
      const result = await runTool(tool, args, readOnlyContext(), 5);
      expect(result).toEqual(denied());
    },
  );

  it('rejects an allowlisted MCP tool', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const }));

    const mcpTool: Tool = {
      ...echoTool,
      id: 'mcp__demo__write',
      classification: 'unverified',
      execute,
    };

    const result = await runTool(mcpTool, { value: 'x' }, readOnlyContext(), 5);
    expect(result).toEqual(denied());
    expect(execute).not.toHaveBeenCalled();
  });

  it('still asks the policy for an admitted read', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const }));

    const grepTool: Tool<{ scopes: Array<string> }> = {
      id: 'grep',
      description: 'searches the scopes it names',
      classification: 'read_only',
      inputSchema: z.strictObject({ scopes: z.array(z.string()).min(1) }),
      admission: nativeGrepTool.admission,
      execute,
    };

    const result = await runTool(
      grepTool,
      { scopes: ['/repo/src'] },
      {
        ...readOnlyContext(),
        permissionPolicy: compileToolPermissionMap({}, 'empty-policy'),
      },
      5,
    );

    expect(result).toMatchObject({ type: 'permission_denied' });

    if (result.status !== 'error') throw new Error('expected a refusal');
    expect(result.message).toContain('No allow rule permits this call.');
    expect(execute).not.toHaveBeenCalled();
  });

  it('executes a read the policy allows', async () => {
    const result = await runTool(
      echoTool,
      { value: 'x' },
      readOnlyContext(),
      5,
    );

    expect(result).toEqual({ status: 'success', value: 'x' });
  });

  it('admits Workspace exit', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const }));

    const exitTool: Tool<Record<never, never>> = {
      id: 'exit_workspace',
      description: 'clears the binding',
      classification: 'write_low_risk',
      inputSchema: z.strictObject({}),
      execute,
    };

    const result = await runTool(exitTool, {}, readOnlyContext(), 5);
    expect(result).toEqual({ status: 'success' });
    expect(execute).toHaveBeenCalledOnce();
  });

  /** A Workspace-entry stand-in: the ceiling reads only its id and args. */
  function enterTool(
    execute: (
      context: ToolContext,
      args: { path: string; worktree?: { name?: string } },
    ) => ToolResult | Promise<ToolResult>,
  ): Tool<{ path: string; worktree?: { name?: string } }> {
    return {
      id: 'enter_workspace',
      description: 'binds a root',
      classification: 'execute_code',
      admission: { path: 'mutation' },
      inputSchema: z.strictObject({
        path: z.string().min(1),
        worktree: z.strictObject({ name: z.string().optional() }).optional(),
      }),
      execute,
    };
  }

  it('admits a plain Workspace entry', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const }));

    const result = await runTool(
      enterTool(execute),
      { path: '/repo' },
      readOnlyContext(),
      5,
    );

    expect(result).toEqual({ status: 'success' });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('rejects a worktree entry without probing', async () => {
    const execute = vi.fn(() => ({ status: 'success' as const }));

    const result = await runTool(
      enterTool(execute),
      { path: '/repo', worktree: { name: 'fix' } },
      readOnlyContext(),
      5,
    );

    expect(result).toEqual(denied());
    expect(execute).not.toHaveBeenCalled();
  });

  it('records the ceiling reason and no clause reference before the policy', async () => {
    const decisions: Array<unknown> = [];

    const result = await runTool(
      bashTool,
      { command: 'git reset --hard HEAD' },
      readOnlyContext({
        permissionPolicy: compileToolPermissionMap(
          {
            bash: {
              allow: true,
              reject: [{ field: 'command', literal: 'git reset --hard HEAD' }],
            },
          },
          'recommended',
        ),
      }),
      5,
      (decision) => {
        decisions.push(decision);
      },
    );

    expect(result).toEqual(denied());
    expect(decisions).toEqual([
      {
        policyId: 'recommended',
        decision: 'reject',
        reason: 'permission_mode_read_only',
        reference: null,
      },
    ]);
  });

  it('rejects a remote command before resolving its host', async () => {
    const ssh = fakeSsh();

    const result = await runTool(
      bashTool,
      { command: 'pwd', cwd: 'ssh://devbox/repo' },
      readOnlyContext({ sshClient: ssh.client }),
      5,
    );

    expect(result).toEqual(denied());
    expect(ssh.resolve).not.toHaveBeenCalled();
  });

  it('evaluates an admitted call as default does', async () => {
    const result = await runTool(
      nativeReadTool,
      { path: '/home/me/.ssh/id_ed25519' },
      {
        ...fakeContext(),
        permissionMode: 'read-only',
        permissionPolicy: compileToolPermissionMap(
          {
            read: {
              allow: true,
              reject: [{ field: 'path', regex: '^/home/me/\\.ssh(?:/|$)' }],
            },
          },
          'read-policy',
        ),
      },
      5,
    );

    expect(result).toMatchObject({ type: 'permission_denied' });

    if (result.status !== 'error') throw new Error('expected a refusal');
    expect(result.message).toContain('A reject rule matched.');
  });

  it('refuses invalid arguments before the ceiling', async () => {
    const result = await runTool(
      bashTool,
      { command: 123 },
      readOnlyContext(),
      5,
    );

    expect(result).toMatchObject({ type: 'invalid_input' });
  });

  it('resolves no SSH host for a read-only call without a trusted policy', async () => {
    const ssh = fakeSsh();

    const result = await runTool(
      bashTool,
      { command: 'pwd', cwd: 'ssh://devbox/repo' },
      {
        ...readOnlyContext({ sshClient: ssh.client }),
        permissionPolicy: undefined,
      },
      5,
    );

    expect(result).toMatchObject({ type: 'permission_denied' });
    expect(ssh.resolve).not.toHaveBeenCalled();
  });

  it('applies the ceiling to a preview', () => {
    expect(
      previewCall(bashTool, { command: 'echo hi' }, readOnlyContext()),
    ).toBe(false);
    expect(
      previewCall(
        nativeReadTool,
        { path: '/tmp/allowed.md' },
        readOnlyContext(),
      ),
    ).toBe(true);
  });
});

describe('the path each native file tool declares', () => {
  it('is judged as a read for read and as a mutation for the others', () => {
    expect(
      [nativeReadTool, nativeEditTool, nativeWriteTool, enterWorkspaceTool].map(
        (tool) => [tool.id, tool.admission?.path],
      ),
    ).toEqual([
      ['read', 'read'],
      ['edit', 'mutation'],
      ['write', 'mutation'],
      ['enter_workspace', 'mutation'],
    ]);
  });
});
