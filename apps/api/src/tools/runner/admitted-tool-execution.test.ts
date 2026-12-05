import { type TenantRunner, bindOwnerRunner } from '../../db/tenant-db.service';
import { bashTool } from '../bash';
import { executeAdmittedTool } from './admitted-tool-execution';
import { type Tool, type ToolContext, type ToolResult } from '../types';
import { WAIT_SUSPENSION } from '../../runs/run-wait-suspension';

describe('executeAdmittedTool', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('passes a wait suspension sentinel through without rendering it', async () => {
    const execute = vi.fn(() => WAIT_SUSPENSION);

    const tool: Tool = {
      id: 'wait',
      description: 'Wait for background jobs.',
      classification: 'read_only',
      inputSchema: { type: 'object' },
      execute,
    };

    const context: ToolContext = {
      userId: 'owner',
      chatId: 'chat',
      configuredCredentials: [],
      ownerDb: bindOwnerRunner(
        {
          runAs: <T>() => Promise.reject<T>(new Error('unused tenant DB')),
        } satisfies TenantRunner,
        'owner',
      ),
    };

    await expect(executeAdmittedTool(tool, {}, context, 1)).resolves.toBe(
      WAIT_SUSPENSION,
    );
    expect(execute).toHaveBeenCalledOnce();
  });
  it('does not apply the call timeout to a daemon Bash job', async () => {
    const { promise: execution, resolve } = Promise.withResolvers<ToolResult>();
    let executionContext: ToolContext | undefined;

    vi.spyOn(bashTool, 'execute').mockImplementation((context) => {
      executionContext = context;

      return execution;
    });

    const result = executeAdmittedTool(
      bashTool,
      { command: 'sleep 1' },
      {
        userId: 'owner',
        chatId: 'chat',
        configuredCredentials: [],
        localMachine: 'host-a',
        defaultMachine: 'host-a',
        ownerDb: bindOwnerRunner(
          {
            runAs: <T>() => Promise.reject<T>(new Error('unused tenant DB')),
          } satisfies TenantRunner,
          'owner',
        ),
      },
      0.001,
    );

    expect(executionContext?.timeoutSignal).toBeUndefined();
    expect(executionContext?.timeoutMs).toBeUndefined();
    resolve({ status: 'success', stdout: 'finished' });
    await expect(result).resolves.toEqual({
      status: 'success',
      stdout: 'finished',
    });
  });

  it('keeps the per-call timeout on standalone SSH Bash', async () => {
    const { promise: execution, resolve } = Promise.withResolvers<ToolResult>();
    let executionContext: ToolContext | undefined;

    vi.spyOn(bashTool, 'execute').mockImplementation((context) => {
      executionContext = context;

      return execution;
    });

    const result = executeAdmittedTool(
      bashTool,
      { command: 'sleep 1', cwd: 'ssh://build/tmp' },
      {
        userId: 'owner',
        chatId: 'chat',
        configuredCredentials: [],
        ownerDb: bindOwnerRunner(
          {
            runAs: <T>() => Promise.reject<T>(new Error('unused tenant DB')),
          } satisfies TenantRunner,
          'owner',
        ),
      },
      0.001,
    );

    await expect(result).resolves.toMatchObject({
      status: 'error',
      type: 'outcome_unknown',
    });
    expect(executionContext?.timeoutSignal?.aborted).toBe(true);
    resolve({ status: 'success', stdout: 'finished' });
  });
  it('classifies an aborted host bash call before command start as cancelled', async () => {
    const abort = new AbortController();
    const { promise: execution } = Promise.withResolvers<ToolResult>();

    const execute = vi.spyOn(bashTool, 'execute').mockImplementation(() => {
      abort.abort();

      return execution;
    });

    const onNativeMutationUnknown = vi.fn();

    const context: ToolContext = {
      userId: 'owner',
      chatId: 'chat',
      configuredCredentials: [],
      ownerDb: bindOwnerRunner(
        {
          runAs: <T>() => Promise.reject<T>(new Error('unused tenant DB')),
        } satisfies TenantRunner,
        'owner',
      ),
      abortSignal: abort.signal,
      onNativeMutationUnknown,
      localMachine: 'host-a',
      defaultMachine: 'host-a',
    };

    const result = await executeAdmittedTool(
      bashTool,
      { command: 'printf never-started' },
      context,
      1,
    );

    expect(result).toMatchObject({ status: 'error', type: 'cancelled' });
    expect(execute).toHaveBeenCalledOnce();
    expect(onNativeMutationUnknown).not.toHaveBeenCalled();
  });

  it('classifies a host bash call aborted by a message before command start', async () => {
    const yielded = new AbortController();

    const execute = vi.spyOn(bashTool, 'execute').mockImplementation(() => {
      yielded.abort();

      return Promise.reject(new Error('cancelled before command start'));
    });

    const onHostCommandStarted = vi.fn();
    const onHostPromotionStarted = vi.fn();

    const context: ToolContext = {
      userId: 'owner',
      chatId: 'chat',
      configuredCredentials: [],
      ownerDb: bindOwnerRunner(
        {
          runAs: <T>() => Promise.reject<T>(new Error('unused tenant DB')),
        } satisfies TenantRunner,
        'owner',
      ),
      yieldSignal: yielded.signal,
      onHostCommandStarted,
      onHostPromotionStarted,
      localMachine: 'host-a',
      defaultMachine: 'host-a',
    };

    const result = await executeAdmittedTool(
      bashTool,
      { command: 'printf never-started' },
      context,
      1,
    );

    expect(result).toMatchObject({ status: 'error', type: 'cancelled' });
    expect(onHostCommandStarted).not.toHaveBeenCalled();
    expect(onHostPromotionStarted).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('keeps a failed remote bash call unknown after a message yield', async () => {
    const yielded = new AbortController();
    let executionContext: ToolContext | undefined;

    const execute = vi
      .spyOn(bashTool, 'execute')
      .mockImplementation((context) => {
        executionContext = context;
        yielded.abort();

        return Promise.reject(new Error('remote command transport failed'));
      });

    const context: ToolContext = {
      userId: 'owner',
      chatId: 'chat',
      configuredCredentials: [],
      ownerDb: bindOwnerRunner(
        {
          runAs: <T>() => Promise.reject<T>(new Error('unused tenant DB')),
        } satisfies TenantRunner,
        'owner',
      ),
      yieldSignal: yielded.signal,
    };

    const result = await executeAdmittedTool(
      bashTool,
      { command: 'printf remote', cwd: 'ssh://build/tmp' },
      context,
      1,
    );

    expect(result).toMatchObject({ status: 'error', type: 'outcome_unknown' });
    expect(executionContext?.timeoutSignal).toBeDefined();
    expect(executionContext?.moveSignal).toBeUndefined();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('forwards host command and promotion event notifications', async () => {
    const commandStarted = vi.fn();
    const promotionStarted = vi.fn();
    const onNativeMutationUnknown = vi.fn();

    const execute = vi
      .spyOn(bashTool, 'execute')
      .mockImplementation((context) => {
        context.onHostCommandStarted?.();
        context.onHostPromotionStarted?.();

        return Promise.resolve({ status: 'success', stdout: 'done' });
      });

    const context: ToolContext = {
      userId: 'owner',
      chatId: 'chat',
      configuredCredentials: [],
      ownerDb: bindOwnerRunner(
        {
          runAs: <T>() => Promise.reject<T>(new Error('unused tenant DB')),
        } satisfies TenantRunner,
        'owner',
      ),
      onHostCommandStarted: commandStarted,
      onHostPromotionStarted: promotionStarted,
      onNativeMutationUnknown,
    };

    const result = await executeAdmittedTool(
      bashTool,
      { command: 'printf local' },
      context,
      1,
    );

    expect(result).toEqual({ status: 'success', stdout: 'done' });
    expect(commandStarted).toHaveBeenCalledOnce();
    expect(promotionStarted).toHaveBeenCalledOnce();
    expect(onNativeMutationUnknown).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('does not treat bash-shaped arguments as host bash for another tool', async () => {
    const abort = new AbortController();
    const onHostPromotionStarted = vi.fn();

    const { promise: execution, resolve } = Promise.withResolvers<ToolResult>();

    let executionContext: ToolContext | undefined;

    const execute = vi.fn((context: ToolContext) => {
      executionContext = context;

      abort.abort();

      return execution;
    });

    // Bash's traits travel with a spread copy, so build a tool that declares
    // none of them: only bash-shaped arguments are shared.
    const tool: Tool = {
      id: 'custom',
      description: bashTool.description,
      classification: bashTool.classification,
      inputSchema: bashTool.inputSchema,
      execute,
    };

    const context: ToolContext = {
      userId: 'owner',
      chatId: 'chat',
      configuredCredentials: [],
      ownerDb: bindOwnerRunner(
        {
          runAs: <T>() => Promise.reject<T>(new Error('unused tenant DB')),
        } satisfies TenantRunner,
        'owner',
      ),
      abortSignal: abort.signal,
      onHostPromotionStarted,
    };

    const resultPromise = executeAdmittedTool(
      tool,
      { command: 'printf not-bash', cwd: '/tmp' },
      context,
      1,
    );

    resolve({ status: 'success', stdout: 'done' });
    const result = await resultPromise;

    expect(result).toEqual({
      status: 'error',
      type: 'cancelled',
      message: 'Tool "custom" was cancelled.',
    });
    expect(executionContext?.timeoutSignal).toBeDefined();
    expect(executionContext?.moveDeadlineAt).toBeUndefined();
    expect(onHostPromotionStarted).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  });
});
