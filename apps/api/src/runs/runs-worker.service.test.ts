/** Worker pickup, execution limits, queue registration and artifact sweeping. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path, { dirname } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';

import { type ConsumeOptions, type QueueConsumer } from '../queue/queue';
import { type InstanceConfigReader } from '../instance-config/instance-config.service';
import { type LlameConfig } from '../instance-config/llame-config';
import { BUILT_IN_DEFAULTS } from '../instance-config/llame-config-defaults';
import { type WorkerConcurrencyResolver } from '../instance-config/worker-profile.service';
import {
  ModelNotAvailableError,
  type ModelClientFactory,
} from '../models/models.service';
import { type Db, type TenantRunner } from '../db/tenant-db.service';
import { RunAbortRegistry, type RunAbortRegistrar } from './run-abort-registry';
import { type RunWaitService } from './run-wait.service';
import { ModelContextExecutionError } from './model-context-errors';
import {
  RUN_CEILING_ABORT_REASON,
  RUN_TIMEOUT_ABORT_REASON,
  type RunExecutor,
  type RunUserMessage,
} from './run-execution.service';
import { type CompactionRunService } from './compaction-run.service';
import { RUN_EXECUTION_CEILING_SECONDS } from './run-queues';
import {
  artifactDirectory,
  SWEEP_AFTER_MS,
} from '../tools/artifacts/host-files';
import { RunEventsRepository, RunsRepository } from './runs-repository';
import { RunsWorkerService } from './runs-worker.service';
import { RUNS_QUEUE, type RunJob } from './run-queues';
import { type CanonicalSearchCoverageGate } from '../search/canonical-search-activation.service';
import { FakeStreamingModelClient } from '../testing/fake-streaming-model-client';

import type { Mock } from 'vitest';

beforeEach(() => {
  vi.spyOn(RunEventsRepository.prototype, 'findFirstByType').mockResolvedValue(
    undefined,
  );
  vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockResolvedValue([]);
});

/** Native Drizzle mock; repository behavior is mocked at its public seam. */
function makeFakeTx(): Db {
  return drizzle.mock();
}

/** A capability the test never exercises still needs a real (throwing) member — an empty object satisfies no narrowed interface either. */
function unstubbed(method: string) {
  return (): never => {
    throw new Error(`${method} was not stubbed for this test`);
  };
}

/**
 * The concrete instantiation of `QueueConsumer['consume']` this suite mocks —
 * both the runs queue and its dead-letter queue share this handler shape.
 * `vi.fn()`'s own generic can't express `consume`'s `<Q extends
 * QueueDefinition<any>>` signature directly, so the mock is typed at this
 * fixed instantiation instead of the generic method.
 */
type ConsumeMockFn = (
  queue: { name: string },
  handler: (job: RunJob) => Promise<void>,
  options?: ConsumeOptions,
) => Promise<string>;

function makeService(
  tx: Db,
  overrides: {
    timeoutSeconds?: number | null;
    models?: ModelClientFactory;
    runExecution?: RunExecutor;
    aborts?: RunAbortRegistrar;
    runWait?: Pick<RunWaitService, 'wakeInTransaction'>;
    canonicalSearchCoverage?: CanonicalSearchCoverageGate;
    allowedTools?: Array<string>;
    machines?: LlameConfig['machines'];
    runsConcurrency?: number | null;
    compactionRun?: Pick<CompactionRunService, 'execute'>;
    tenantDb?: TenantRunner;
  } = {},
) {
  // Named consts (not accessed later as `queue.consume`/`tenantDb.runAs`) so
  // assertions reference a plain vi.fn variable, not an interface method —
  // oxlint's typescript-aware unbound-method rule flags the latter.
  const ensureQueueSpy = vi.fn().mockResolvedValue(undefined);
  const consumeSpy = vi.fn<ConsumeMockFn>().mockResolvedValue('consumer-id');

  const queue: QueueConsumer = {
    ensureQueue: ensureQueueSpy,
    consume: consumeSpy,
  };

  const instanceConfig: InstanceConfigReader = {
    config: {
      ...BUILT_IN_DEFAULTS,
      runs: {
        ...BUILT_IN_DEFAULTS.runs,
        heartbeatSeconds: 15,
        // `null` is a real value here (no budget), not "unset".
        timeoutSeconds:
          overrides.timeoutSeconds !== undefined
            ? overrides.timeoutSeconds
            : 300,
      },
      machines: overrides.machines,
      tools: {
        ...BUILT_IN_DEFAULTS.tools,
        allowed: overrides.allowedTools ?? [],
      },
    },
  };

  // 'runs' is active in this fake profile (concurrency 1) — the test's
  // bootstrap-time assertions (dead-letter consumer registration) exercise
  // the not-gated-off path; profile-gating itself is covered in
  // worker-profile.service.test.ts (design D2/D3, task 7.5).
  const workerProfile: WorkerConcurrencyResolver = {
    concurrencyFor: vi
      .fn()
      .mockReturnValue(
        overrides.runsConcurrency === undefined ? 1 : overrides.runsConcurrency,
      ),
  };

  // Records calls for assertions only — `runAs` below performs the actual
  // invocation, so this must not also call `cb` or the callback would run
  // twice.
  const runAsSpy = vi.fn(
    <T>(_userId: string, _cb: (tx: Db) => T | Promise<T>) => {},
  );

  // A mocked generic method infers a concrete T that can't structurally
  // satisfy `runAs`'s own `<T>`. A plain (non-mocked) arrow function assigned
  // to the generic-typed slot lets TS infer the real generic signature; it
  // delegates to the spy for tracking without ever widening then asserting.
  const defaultRunAs: TenantRunner['runAs'] = (userId, fn) => {
    runAsSpy(userId, fn);

    return fn(tx);
  };

  const tenantDb: TenantRunner = overrides.tenantDb ?? {
    runAs: defaultRunAs,
  };

  const service = new RunsWorkerService(
    queue,
    instanceConfig,
    workerProfile,
    overrides.canonicalSearchCoverage ?? {
      assertReady: () => Promise.resolve(),
    },
    overrides.models ?? { createClient: unstubbed('createClient') },
    overrides.runExecution ?? {
      executeRun: unstubbed('executeRun'),
      settleTerminalRun: unstubbed('settleTerminalRun'),
    },
    tenantDb,
    overrides.aborts ?? {
      register: unstubbed('register'),
      unregister: unstubbed('unregister'),
    },
    overrides.runWait ?? {
      wakeInTransaction: vi.fn().mockResolvedValue(false),
    },
    overrides.compactionRun ?? { execute: () => Promise.resolve(undefined) },
  );

  return { service, consumeSpy, ensureQueueSpy, runAsSpy };
}

/** Capture the handler RunsWorkerService registered on the main runs queue. */
async function captureRunsHandler(
  service: RunsWorkerService,
  consumeSpy: Mock<ConsumeMockFn>,
): Promise<(job: RunJob) => Promise<void>> {
  await service.onApplicationBootstrap();

  const call = consumeSpy.mock.calls.find(
    ([definition]) => definition.name === RUNS_QUEUE.name,
  );

  if (!call) {
    throw new Error('runs consumer was never registered');
  }

  return call[1];
}

describe('RunsWorkerService — runs.dead retry-exhaustion consumer (design D7)', () => {
  const hostRoots: Array<string> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();

    for (const root of hostRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /** A private `$TMPDIR` for this test's artifact root. */
  function hostTmpdir(): string {
    const root = mkdtempSync(path.join(tmpdir(), 'artifact-worker-sweep-'));
    hostRoots.push(root);
    vi.stubEnv('TMPDIR', root);

    return root;
  }

  it('registers a consumer on the runs.dead dead-letter queue at bootstrap', async () => {
    const tx = makeFakeTx();
    const { service, consumeSpy } = makeService(tx);
    await service.onApplicationBootstrap();
    expect(consumeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'runs.dead' }),
      expect.any(Function),
    );
  });

  it('settles a dead-lettered wake with the payload queue identity in the Run owner scope', async () => {
    const tx = makeFakeTx();

    const settleTerminalRun = vi
      .fn<RunExecutor['settleTerminalRun']>()
      .mockResolvedValue({ outcome: 'won' });

    const { service, consumeSpy } = makeService(tx, {
      runExecution: {
        executeRun: unstubbed('executeRun'),
        settleTerminalRun,
      },
    });

    await service.onApplicationBootstrap();

    const deadLetterCall = consumeSpy.mock.calls.find(
      ([definition]) => definition.name === 'runs.dead',
    );

    if (!deadLetterCall) {
      throw new Error('runs.dead consumer was never registered');
    }

    await deadLetterCall[1]({
      runId: 'run-1',
      chatId: 'chat-1',
      userId: 'owner-1',
      modelId: 'system:openai:gpt-5.4-mini',
      userMessage: { id: 'message-1', seq: 1, parts: [] },
      wake: {
        jobId: 'e13c2b4e-a70a-48f5-a2f7-28dd4d74e71b',
        generation: 7,
      },
    });

    expect(settleTerminalRun).toHaveBeenCalledWith({
      runId: 'run-1',
      userId: 'owner-1',
      status: 'expired',
      expectedQueueIdentity: {
        currentJobId: 'e13c2b4e-a70a-48f5-a2f7-28dd4d74e71b',
        wakeGeneration: 7,
      },
      runPayload: {
        status: 'expired',
        message:
          'Run retries exhausted: the worker repeatedly failed to complete it.',
      },
      error: {
        message:
          'Run retries exhausted: the worker repeatedly failed to complete it.',
      },
    });
  });
  it('expires a dead-lettered turn job that has no user message', async () => {
    const settleTerminalRun = vi
      .fn<RunExecutor['settleTerminalRun']>()
      .mockResolvedValue({ outcome: 'won' });

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      runExecution: {
        executeRun: unstubbed('executeRun'),
        settleTerminalRun,
      },
    });

    await service.onApplicationBootstrap();

    const deadLetterCall = consumeSpy.mock.calls.find(
      ([definition]) => definition.name === 'runs.dead',
    );

    if (!deadLetterCall) {
      throw new Error('runs.dead consumer was never registered');
    }

    await deadLetterCall[1]({
      runId: 'run-without-message',
      chatId: 'chat-1',
      userId: 'owner-1',
      modelId: 'system:openai:gpt-5.4-mini',
    });

    expect(settleTerminalRun).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-without-message',
        userId: 'owner-1',
        status: 'expired',
        expectedQueueIdentity: { currentJobId: null, wakeGeneration: 0 },
      }),
    );
  });

  it('removes a Chat artifact directory no attempt reconciled for seven days', async () => {
    hostTmpdir();

    const stale = path.join(
      artifactDirectory('0b0b2a2e-7a7f-4a53-9d0e-2f2f6a3c3b11'),
      'bash-1',
    );

    const live = path.join(
      artifactDirectory('5d0e9d9e-9a5f-4cbb-8a0f-6c4a1f6a2e77'),
      'bash-2',
    );

    mkdirSync(stale, { recursive: true, mode: 0o700 });
    mkdirSync(live, { recursive: true, mode: 0o700 });
    const staleSeen = new Date(Date.now() - SWEEP_AFTER_MS - 1);
    utimesSync(dirname(dirname(stale)), staleSeen, staleSeen);
    const tx = makeFakeTx();

    const { service } = makeService(tx, {
      allowedTools: ['bash'],
      machines: { local: 'host-a', default: 'host-a', hosts: { 'host-a': {} } },
    });

    await service.onApplicationBootstrap();

    // The startup sweep runs in the background.
    await vi.waitFor(() =>
      expect(existsSync(dirname(dirname(stale)))).toBe(false),
    );
    expect(existsSync(dirname(dirname(live)))).toBe(true);
  });

  it('sweeps nothing when the worker keeps no host files', async () => {
    hostTmpdir();

    const stale = path.join(
      artifactDirectory('0b0b2a2e-7a7f-4a53-9d0e-2f2f6a3c3b11'),
      'bash-1',
    );

    mkdirSync(stale, { recursive: true, mode: 0o700 });
    const staleSeen = new Date(Date.now() - SWEEP_AFTER_MS - 1);
    utimesSync(dirname(dirname(stale)), staleSeen, staleSeen);
    const tx = makeFakeTx();
    const { service } = makeService(tx, { allowedTools: ['read'] });

    await service.onApplicationBootstrap();

    expect(existsSync(dirname(dirname(stale)))).toBe(true);
  });
});

describe('RunsWorkerService — canonical search coverage admission', () => {
  const localToolCases: Array<[string, Array<string>]> = [
    ['without a local search tool', []],
    ['with a local search tool', ['search_conversations']],
  ];

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(localToolCases)(
    'gates a runs-consuming worker before queue registration %s',
    async (_name, allowedTools) => {
      const assertReady = vi.fn().mockResolvedValue(undefined);

      const { service, consumeSpy } = makeService(makeFakeTx(), {
        allowedTools,
        canonicalSearchCoverage: { assertReady },
      });

      await service.onApplicationBootstrap();

      expect(assertReady).toHaveBeenCalledTimes(1);
      expect(assertReady.mock.invocationCallOrder[0]).toBeLessThan(
        consumeSpy.mock.invocationCallOrder[0],
      );
    },
  );

  it('fails before registering a runs consumer when coverage is incomplete', async () => {
    const assertReady = vi
      .fn()
      .mockRejectedValue(new Error('aggregate coverage incomplete'));

    const { service, consumeSpy, ensureQueueSpy } = makeService(makeFakeTx(), {
      canonicalSearchCoverage: { assertReady },
    });

    await expect(service.onApplicationBootstrap()).rejects.toThrow(
      'aggregate coverage incomplete',
    );
    expect(ensureQueueSpy).not.toHaveBeenCalled();
    expect(consumeSpy).not.toHaveBeenCalled();
  });

  it('skips coverage and queue registration for a non-Run worker profile', async () => {
    const assertReady = vi.fn().mockResolvedValue(undefined);

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      allowedTools: ['search_conversations'],
      runsConcurrency: null,
      canonicalSearchCoverage: { assertReady },
    });

    await service.onApplicationBootstrap();

    expect(assertReady).not.toHaveBeenCalled();
    expect(consumeSpy).not.toHaveBeenCalled();
  });
});

describe('RunsWorkerService — pickup cancellation and post-drain liveness', () => {
  const job: RunJob & { userMessage: RunUserMessage } = {
    runId: 'run-worker-liveness',
    chatId: 'chat-1',
    userId: 'owner-xyz',
    modelId: 'system:openai:gpt-5.4-mini',
    userMessage: {
      id: 'msg-1',
      seq: 1,
      parts: [{ type: 'text', text: 'Continue.' }],
    } satisfies RunUserMessage,
  };

  const queuedRun = {
    workspacePin: null,
    id: job.runId,
    kind: 'turn' as const,
    origin: 'owner' as const,
    messageId: job.userMessage.id,
    chatId: job.chatId,
    userId: job.userId,
    modelId: job.modelId,
    selector: job.modelId,
    selectedEffort: null,
    selectionRevision: null,
    activeAttemptId: null,
    completedAttemptId: null,
    turnToolAvailability: null,
    effort: null,
    permissionMode: 'default' as const,
    status: 'queued' as const,
    cancelRequestedAt: null,
    startedAt: null,
    finishedAt: null,
    error: null,
    workerId: null,
    createdAt: new Date(),
    followUpAction: null,
    sourceRunId: null,
    wakeGeneration: 0,
    currentJobId: null,
    awaiting: null,
  };

  const cancellationMessage =
    'Run was cancelled before this worker attempt started.';

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('rejects a turn job without a user message so the queue dead-letters it', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(queuedRun);
    const executeRun = vi.fn();
    const tx = makeFakeTx();

    const { service, consumeSpy } = makeService(tx, {
      runExecution: {
        executeRun,
        settleTerminalRun: unstubbed('settleTerminalRun'),
      },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await expect(
      handler({
        runId: job.runId,
        chatId: job.chatId,
        userId: job.userId,
        modelId: job.modelId,
      }),
    ).rejects.toThrow(`Turn Run ${job.runId} has no user message.`);
    expect(executeRun).not.toHaveBeenCalled();
  });

  it('rejects a resolved stream drain when the owner-scoped run is still nonterminal so the queue retries', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce(queuedRun)
      .mockResolvedValueOnce(queuedRun)
      .mockResolvedValueOnce({
        ...queuedRun,
        status: 'running_model',
        startedAt: new Date(),
      });
    const consumeStream = vi.fn().mockResolvedValue(undefined);
    const executeRun = vi.fn().mockResolvedValue({ consumeStream });
    const abort = new AbortController();
    const unregister = vi.fn();
    const tx = makeFakeTx();

    const { service, consumeSpy, runAsSpy } = makeService(tx, {
      models: { createClient: vi.fn().mockReturnValue({}) },
      runExecution: {
        executeRun,
        settleTerminalRun: unstubbed('settleTerminalRun'),
      },
      aborts: {
        register: vi.fn().mockReturnValue(abort),
        unregister,
      },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await expect(handler(job)).rejects.toThrow(
      `Run ${job.runId} stream drained without a durable terminal or suspension state.`,
    );

    expect(consumeStream).toHaveBeenCalledTimes(1);
    expect(runAsSpy).toHaveBeenLastCalledWith(job.userId, expect.any(Function));
    expect(unregister).toHaveBeenCalledWith(job.runId, abort);
  });
  it.each([
    ['the job id', { currentJobId: 'replacement-job', wakeGeneration: 4 }],
    ['the wake generation', { currentJobId: 'wake-job', wakeGeneration: 5 }],
  ] as const)(
    'does not treat a drained wake as current after %s changed',
    async (_description, changedIdentity) => {
      const matchingWake = {
        ...queuedRun,
        status: 'running_model' as const,
        currentJobId: 'wake-job',
        wakeGeneration: 4,
      };

      vi.spyOn(RunsRepository.prototype, 'findById')
        .mockResolvedValueOnce({
          ...queuedRun,
          status: 'awaiting_jobs',
          currentJobId: 'wake-job',
          wakeGeneration: 4,
        })
        .mockResolvedValueOnce(matchingWake)
        .mockResolvedValueOnce(matchingWake)
        .mockResolvedValueOnce({ ...matchingWake, ...changedIdentity });
      const abort = new AbortController();
      const unregister = vi.fn();

      const executeRun = vi.fn().mockResolvedValue({
        consumeStream: vi.fn().mockResolvedValue(undefined),
      });

      const { service, consumeSpy } = makeService(makeFakeTx(), {
        models: { createClient: vi.fn().mockReturnValue({}) },
        runExecution: {
          executeRun,
          settleTerminalRun: unstubbed('settleTerminalRun'),
        },
        aborts: {
          register: vi.fn().mockReturnValue(abort),
          unregister,
        },
        runWait: { wakeInTransaction: vi.fn().mockResolvedValue(true) },
      });

      const handler = await captureRunsHandler(service, consumeSpy);

      await expect(
        handler({
          ...job,
          wake: { jobId: 'wake-job', generation: 4 },
        }),
      ).resolves.toBeUndefined();

      expect(executeRun).toHaveBeenCalledOnce();
      expect(unregister).toHaveBeenCalledWith(job.runId, abort);
    },
  );

  it('does not retry a drained no-wake job after another wake takes ownership', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce(queuedRun)
      .mockResolvedValueOnce(queuedRun)
      .mockResolvedValueOnce({
        ...queuedRun,
        status: 'running_model',
        currentJobId: 'wake-job',
        wakeGeneration: 4,
      });

    const executeRun = vi.fn().mockResolvedValue({
      consumeStream: vi.fn().mockResolvedValue(undefined),
    });

    const abort = new AbortController();

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: { createClient: vi.fn().mockReturnValue({}) },
      runExecution: {
        executeRun,
        settleTerminalRun: unstubbed('settleTerminalRun'),
      },
      aborts: {
        register: vi.fn().mockReturnValue(abort),
        unregister: vi.fn(),
      },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await expect(handler(job)).resolves.toBeUndefined();

    expect(executeRun).toHaveBeenCalledOnce();
  });
  it('retries when a drained wake still owns a nonterminal Run', async () => {
    const currentRun = {
      ...queuedRun,
      status: 'running_model' as const,
      currentJobId: 'wake-job',
      wakeGeneration: 4,
    };

    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce({
        ...currentRun,
        status: 'awaiting_jobs',
      })
      .mockResolvedValueOnce(currentRun)
      .mockResolvedValueOnce(currentRun)
      .mockResolvedValueOnce(currentRun);
    const abort = new AbortController();

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: { createClient: vi.fn().mockReturnValue({}) },
      runExecution: {
        executeRun: vi.fn().mockResolvedValue({
          consumeStream: vi.fn().mockResolvedValue(undefined),
        }),
        settleTerminalRun: unstubbed('settleTerminalRun'),
      },
      aborts: {
        register: vi.fn().mockReturnValue(abort),
        unregister: vi.fn(),
      },
      runWait: { wakeInTransaction: vi.fn().mockResolvedValue(true) },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await expect(
      handler({
        ...job,
        wake: { jobId: 'wake-job', generation: 4 },
      }),
    ).rejects.toThrow(
      `Run ${job.runId} stream drained without a durable terminal or suspension state.`,
    );
  });

  it('ignores an initial queue job after a wake identity has replaced it', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue({
      ...queuedRun,
      currentJobId: 'wake-job',
      wakeGeneration: 4,
    });
    const createClient = vi.fn();
    const executeRun = vi.fn();
    const settleTerminalRun = vi.fn();

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: { createClient },
      runExecution: { executeRun, settleTerminalRun },
    });

    await (
      await captureRunsHandler(service, consumeSpy)
    )(job);

    expect(createClient).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(settleTerminalRun).not.toHaveBeenCalled();
  });

  it('passes the current initial queue identity to execution', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce(queuedRun)
      .mockResolvedValueOnce({
        ...queuedRun,
        status: 'running_model',
        startedAt: new Date(),
      })
      .mockResolvedValueOnce({
        ...queuedRun,
        status: 'completed',
        finishedAt: new Date(),
      });

    const executeRun = vi.fn().mockResolvedValue({
      consumeStream: vi.fn().mockResolvedValue(undefined),
    });

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: { createClient: vi.fn().mockReturnValue({}) },
      runExecution: {
        executeRun,
        settleTerminalRun: unstubbed('settleTerminalRun'),
      },
      aborts: {
        register: vi.fn().mockReturnValue(new AbortController()),
        unregister: vi.fn(),
      },
    });

    await (
      await captureRunsHandler(service, consumeSpy)
    )(job);

    expect(executeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedQueueIdentity: { currentJobId: null, wakeGeneration: 0 },
      }),
    );
  });

  it('ignores a wake job whose generation is no longer current', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue({
      ...queuedRun,
      currentJobId: 'current-job',
      wakeGeneration: 4,
    });
    const createClient = vi.fn();
    const settleTerminalRun = vi.fn();

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: { createClient },
      runExecution: {
        executeRun: unstubbed('executeRun'),
        settleTerminalRun,
      },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler({
      ...job,
      wake: { generation: 3, jobId: 'stale-job' },
    });

    expect(createClient).not.toHaveBeenCalled();
    expect(settleTerminalRun).not.toHaveBeenCalled();
  });
  it('ignores a normal job after another queue identity became current', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue({
      ...queuedRun,
      currentJobId: 'replacement-job',
    });
    const createClient = vi.fn();
    const executeRun = vi.fn();

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: { createClient },
      runExecution: {
        executeRun,
        settleTerminalRun: unstubbed('settleTerminalRun'),
      },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler(job);

    expect(createClient).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
  });

  it('does not execute when the current deadline wake loses its transactional claim', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue({
      ...queuedRun,
      status: 'awaiting_jobs',
      currentJobId: 'deadline-job',
      wakeGeneration: 4,
    });
    const wakeInTransaction = vi.fn().mockResolvedValue(false);
    const createClient = vi.fn();
    const executeRun = vi.fn();

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: { createClient },
      runExecution: {
        executeRun,
        settleTerminalRun: unstubbed('settleTerminalRun'),
      },
      runWait: { wakeInTransaction },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler({
      ...job,
      wake: { generation: 4, jobId: 'deadline-job' },
    });

    expect(wakeInTransaction).toHaveBeenCalledOnce();
    expect(createClient).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
  });

  it('refuses a stale queue job id even when its generation is current', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue({
      ...queuedRun,
      currentJobId: 'current-job',
      wakeGeneration: 4,
    });
    const createClient = vi.fn();
    const settleTerminalRun = vi.fn();
    const wakeInTransaction = vi.fn();

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: { createClient },
      runExecution: {
        executeRun: unstubbed('executeRun'),
        settleTerminalRun,
      },
      runWait: { wakeInTransaction },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler({
      ...job,
      wake: { generation: 4, jobId: 'stale-job' },
    });

    expect(wakeInTransaction).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
    expect(settleTerminalRun).not.toHaveBeenCalled();
  });

  it('refuses a stale generation even when the queue job id is current', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue({
      ...queuedRun,
      currentJobId: 'current-job',
      wakeGeneration: 4,
    });
    const createClient = vi.fn();
    const settleTerminalRun = vi.fn();
    const wakeInTransaction = vi.fn().mockResolvedValue(false);

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: { createClient },
      runExecution: {
        executeRun: unstubbed('executeRun'),
        settleTerminalRun,
      },
      runWait: { wakeInTransaction },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler({
      ...job,
      wake: { generation: 3, jobId: 'current-job' },
    });

    expect(wakeInTransaction).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
    expect(settleTerminalRun).not.toHaveBeenCalled();
  });
  it('does not read the start event when no run budget is configured', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce(queuedRun)
      .mockResolvedValueOnce(queuedRun)
      .mockResolvedValueOnce({ ...queuedRun, status: 'completed' });

    const findFirstByType = vi.spyOn(
      RunEventsRepository.prototype,
      'findFirstByType',
    );

    const executeRun = vi.fn().mockResolvedValue({
      consumeStream: vi.fn().mockResolvedValue(undefined),
    });

    const abort = new AbortController();

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      timeoutSeconds: null,
      models: { createClient: vi.fn().mockReturnValue({}) },
      runExecution: {
        executeRun,
        settleTerminalRun: unstubbed('settleTerminalRun'),
      },
      aborts: { register: vi.fn().mockReturnValue(abort), unregister: vi.fn() },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler(job);

    expect(executeRun).toHaveBeenCalledOnce();
    expect(findFirstByType).not.toHaveBeenCalled();
  });

  it('does not subtract a two-day jobs wait from the run execution budget', async () => {
    const startedAt = new Date('2026-11-13T12:00:00.000Z');
    const suspendedAt = new Date(startedAt.getTime() + 10_000);
    const resumedAt = new Date(suspendedAt.getTime() + 2 * 24 * 60 * 60 * 1000);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(resumedAt.getTime() + 10_000));
    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce({
        ...queuedRun,
        status: 'awaiting_jobs',
        currentJobId: 'wake-job',
        wakeGeneration: 4,
      })
      .mockResolvedValueOnce({
        ...queuedRun,
        currentJobId: 'wake-job',
        wakeGeneration: 4,
      });
    vi.spyOn(
      RunEventsRepository.prototype,
      'findFirstByType',
    ).mockResolvedValue({
      sequence: 1,
      runId: job.runId,
      eventType: 'run.started',
      payload: { status: 'running_model' },
      createdAt: startedAt,
    });
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockResolvedValue([
      {
        sequence: 2,
        runId: job.runId,
        eventType: 'run.suspended',
        payload: { kind: 'jobs', generation: 4 },
        createdAt: suspendedAt,
      },
      {
        sequence: 3,
        runId: job.runId,
        eventType: 'run.resumed',
        payload: { kind: 'jobs', generation: 4 },
        createdAt: resumedAt,
      },
    ]);
    const createClient = vi.fn();
    const executeRun = vi.fn();
    const settleTerminalRun = vi.fn().mockResolvedValue({ outcome: 'won' });

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      timeoutSeconds: 300,
      models: { createClient },
      runExecution: { executeRun, settleTerminalRun },
      runWait: { wakeInTransaction: vi.fn().mockResolvedValue(true) },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler({
      ...job,
      wake: { generation: 4, jobId: 'wake-job' },
    });

    expect(createClient).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(settleTerminalRun).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'expired',
        expectedQueueIdentity: {
          currentJobId: 'wake-job',
          wakeGeneration: 4,
        },
      }),
    );
  });

  it('subtracts a two-day quota suspension from the run budget after its wake is appended', async () => {
    const startedAt = new Date('2026-11-13T12:00:00.000Z');
    const suspendedAt = new Date(startedAt.getTime() + 10_000);
    const resumedAt = new Date(suspendedAt.getTime() + 2 * 24 * 60 * 60 * 1000);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(resumedAt.getTime() + 10_000));
    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce({
        ...queuedRun,
        status: 'awaiting_quota',
        currentJobId: 'wake-job',
        wakeGeneration: 4,
      })
      .mockResolvedValueOnce({
        ...queuedRun,
        currentJobId: 'wake-job',
        wakeGeneration: 4,
      })
      .mockResolvedValueOnce({
        ...queuedRun,
        currentJobId: 'wake-job',
        wakeGeneration: 4,
      })
      .mockResolvedValueOnce({
        ...queuedRun,
        status: 'awaiting_quota',
        currentJobId: 'wake-job',
        wakeGeneration: 4,
      });
    vi.spyOn(
      RunEventsRepository.prototype,
      'findFirstByType',
    ).mockResolvedValue({
      sequence: 1,
      runId: job.runId,
      eventType: 'run.started',
      payload: { status: 'running_model' },
      createdAt: startedAt,
    });
    const eventReadOrder: Array<string> = [];

    const wakeInTransaction = vi.fn(() => {
      eventReadOrder.push('wake');

      return Promise.resolve(true);
    });

    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockImplementation(
      (_runId, _userId, options) => {
        eventReadOrder.push('events');

        const events = [
          {
            sequence: 2,
            runId: job.runId,
            eventType: 'run.suspended',
            payload: { kind: 'quota', generation: 4 },
            createdAt: suspendedAt,
          },
          {
            sequence: 3,
            runId: job.runId,
            eventType: 'run.resumed',
            payload: { kind: 'quota', generation: 4 },
            createdAt: resumedAt,
          },
        ];

        return Promise.resolve(
          events.filter(
            (row) =>
              options?.eventTypes === undefined ||
              options.eventTypes.some((type) => type === row.eventType),
          ),
        );
      },
    );
    const abort = new AbortController();

    const executeRun = vi.fn(async () => {
      await vi.advanceTimersByTimeAsync(279_999);
      expect(abort.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(abort.signal.aborted).toBe(true);

      return new FakeStreamingModelClient().streamText({
        messages: [{ role: 'user', content: 'Resume the waiting Run.' }],
        chat: { id: job.chatId, lane: 'main' },
      });
    });

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      timeoutSeconds: 300,
      models: { createClient: vi.fn().mockReturnValue({}) },
      runExecution: {
        executeRun,
        settleTerminalRun: unstubbed('settleTerminalRun'),
      },
      aborts: {
        register: vi.fn().mockReturnValue(abort),
        unregister: vi.fn(),
      },
      runWait: { wakeInTransaction },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler({
      ...job,
      wake: { generation: 4, jobId: 'wake-job' },
    });

    expect(eventReadOrder).toEqual(['wake', 'events']);
    expect(executeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedQueueIdentity: {
          currentJobId: 'wake-job',
          wakeGeneration: 4,
        },
      }),
    );
  });

  it('accepts the current wake and expires it against the original run start budget', async () => {
    const startedAt = new Date('2026-11-13T12:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(startedAt.getTime() + 300_000));
    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce({
        ...queuedRun,
        status: 'awaiting_jobs',
        currentJobId: 'deadline-job',
        wakeGeneration: 4,
      })
      .mockResolvedValueOnce({
        ...queuedRun,
        currentJobId: 'deadline-job',
        wakeGeneration: 4,
      });
    vi.spyOn(
      RunEventsRepository.prototype,
      'findFirstByType',
    ).mockResolvedValue({
      sequence: 1,
      runId: job.runId,
      eventType: 'run.started',
      payload: { status: 'running_model' },
      createdAt: startedAt,
    });
    const wakeInTransaction = vi.fn().mockResolvedValue(true);
    const createClient = vi.fn();
    const settleTerminalRun = vi.fn().mockResolvedValue({ outcome: 'won' });

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      timeoutSeconds: 300,
      models: { createClient },
      runExecution: {
        executeRun: unstubbed('executeRun'),
        settleTerminalRun,
      },
      runWait: { wakeInTransaction },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler({
      ...job,
      wake: { generation: 4, jobId: 'deadline-job' },
    });

    expect(wakeInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        runId: job.runId,
        userId: job.userId,
        generation: 4,
        cause: 'timeout',
        deadlineJobId: 'deadline-job',
      }),
    );
    expect(createClient).not.toHaveBeenCalled();
    expect(settleTerminalRun).toHaveBeenCalledOnce();
    expect(settleTerminalRun).toHaveBeenCalledWith({
      runId: job.runId,
      userId: job.userId,
      status: 'expired',
      expectedQueueIdentity: {
        currentJobId: 'deadline-job',
        wakeGeneration: 4,
      },
      runPayload: {
        status: 'expired',
        message: 'Run timed out: exceeded its wall-clock budget.',
      },
      error: { message: 'Run timed out: exceeded its wall-clock budget.' },
    });
  });

  it('expires at the absolute deadline after a delayed cancellation read', async () => {
    const startedAt = new Date('2026-11-13T12:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(startedAt.getTime() + 10_000));
    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce({ ...queuedRun })
      .mockResolvedValueOnce({ ...queuedRun });
    vi.spyOn(
      RunEventsRepository.prototype,
      'findFirstByType',
    ).mockResolvedValue({
      sequence: 1,
      runId: job.runId,
      eventType: 'run.started',
      payload: { status: 'running_model' },
      createdAt: startedAt,
    });
    const runAsSpy = vi.fn();

    const delayedTenantDb: TenantRunner = {
      runAs: async (userId, callback) => {
        runAsSpy(userId);

        if (runAsSpy.mock.calls.length === 2) {
          await vi.advanceTimersByTimeAsync(291_000);
        }

        return callback(makeFakeTx());
      },
    };

    const createClient = vi.fn();
    const executeRun = vi.fn();
    const settleTerminalRun = vi.fn().mockResolvedValue({ outcome: 'won' });

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      timeoutSeconds: 300,
      tenantDb: delayedTenantDb,
      models: { createClient },
      runExecution: { executeRun, settleTerminalRun },
      aborts: {
        register: vi.fn().mockReturnValue(new AbortController()),
        unregister: vi.fn(),
      },
    });

    await (
      await captureRunsHandler(service, consumeSpy)
    )(job);

    expect(createClient).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(settleTerminalRun).toHaveBeenCalledOnce();
    expect(settleTerminalRun.mock.calls[0]?.[0]).toMatchObject({
      status: 'expired',
      expectedQueueIdentity: { currentJobId: null, wakeGeneration: 0 },
    });
  });
  it('settles cancellation rather than expiry when both arrive at the pickup deadline', async () => {
    const startedAt = new Date('2026-11-13T12:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(startedAt.getTime() + 10_000));
    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce({ ...queuedRun })
      .mockResolvedValueOnce({
        ...queuedRun,
        cancelRequestedAt: new Date(startedAt.getTime() + 300_000),
      });
    vi.spyOn(
      RunEventsRepository.prototype,
      'findFirstByType',
    ).mockResolvedValue({
      sequence: 1,
      runId: job.runId,
      eventType: 'run.started',
      payload: { status: 'running_model' },
      createdAt: startedAt,
    });
    const runAsSpy = vi.fn();

    const tenantDb: TenantRunner = {
      runAs: async (_userId, callback) => {
        runAsSpy();

        if (runAsSpy.mock.calls.length === 2) {
          await vi.advanceTimersByTimeAsync(290_000);
        }

        return callback(makeFakeTx());
      },
    };

    const abort = new AbortController();
    const createClient = vi.fn();
    const executeRun = vi.fn();
    const settleTerminalRun = vi.fn().mockResolvedValue({ outcome: 'won' });

    const aborts: RunAbortRegistrar = {
      register: vi.fn().mockReturnValue(abort),
      unregister: vi.fn(),
    };

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      timeoutSeconds: 300,
      tenantDb,
      models: { createClient },
      runExecution: { executeRun, settleTerminalRun },
      aborts,
    });

    await (
      await captureRunsHandler(service, consumeSpy)
    )(job);

    expect(createClient).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(settleTerminalRun).toHaveBeenCalledOnce();
    expect(settleTerminalRun.mock.calls[0]?.[0]).toMatchObject({
      status: 'cancelled',
      expectedQueueIdentity: { currentJobId: null, wakeGeneration: 0 },
    });
  });

  it.each([
    { label: 'one millisecond before', delayMs: 289_999, expires: false },
    { label: 'exactly at', delayMs: 290_000, expires: true },
  ])(
    'rechecks the budget after cancellation lookup when it is $label the deadline',
    async ({ delayMs, expires }) => {
      const startedAt = new Date('2026-11-13T12:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(new Date(startedAt.getTime() + 10_000));
      vi.spyOn(RunsRepository.prototype, 'findById')
        .mockResolvedValueOnce({ ...queuedRun })
        .mockResolvedValueOnce({ ...queuedRun })
        .mockResolvedValueOnce({ ...queuedRun, status: 'completed' });
      vi.spyOn(
        RunEventsRepository.prototype,
        'findFirstByType',
      ).mockResolvedValue({
        sequence: 1,
        runId: job.runId,
        eventType: 'run.started',
        payload: { status: 'running_model' },
        createdAt: startedAt,
      });

      const runAsSpy = vi.fn();

      const delayedTenantDb: TenantRunner = {
        runAs: async (_userId, callback) => {
          runAsSpy();

          if (runAsSpy.mock.calls.length === 2) {
            await vi.advanceTimersByTimeAsync(delayMs);
          }

          return callback(makeFakeTx());
        },
      };

      const abort = new AbortController();

      const executeRun = vi.fn().mockResolvedValue({
        consumeStream: async () => {
          await vi.advanceTimersByTimeAsync(1);
        },
      });

      const createClient = vi.fn().mockReturnValue({});
      const settleTerminalRun = vi.fn().mockResolvedValue({ outcome: 'won' });

      const { service, consumeSpy } = makeService(makeFakeTx(), {
        timeoutSeconds: 300,
        tenantDb: delayedTenantDb,
        models: { createClient },
        runExecution: { executeRun, settleTerminalRun },
        aborts: {
          register: vi.fn().mockReturnValue(abort),
          unregister: vi.fn(),
        },
      });

      await (
        await captureRunsHandler(service, consumeSpy)
      )(job);

      if (expires) {
        expect(createClient).not.toHaveBeenCalled();
        expect(executeRun).not.toHaveBeenCalled();
        expect(settleTerminalRun).toHaveBeenCalledOnce();
        expect(settleTerminalRun.mock.calls[0]?.[0]).toMatchObject({
          status: 'expired',
        });
      } else {
        expect(createClient).toHaveBeenCalledOnce();
        expect(executeRun).toHaveBeenCalledOnce();
        expect(abort.signal.aborted).toBe(true);
        expect(settleTerminalRun).not.toHaveBeenCalled();
      }
    },
  );

  it('routes a cancellation already visible at initial pickup through central terminal settlement', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue({
      ...queuedRun,
      cancelRequestedAt: new Date(),
    });

    const settleTerminalRun = vi.fn().mockResolvedValue({
      outcome: 'won' as const,
    });

    const tx = makeFakeTx();

    const { service, consumeSpy } = makeService(tx, {
      runExecution: {
        executeRun: unstubbed('executeRun'),
        settleTerminalRun,
      },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler(job);

    expect(settleTerminalRun).toHaveBeenCalledWith({
      runId: job.runId,
      userId: job.userId,
      status: 'cancelled',
      runPayload: { status: 'cancelled', message: cancellationMessage },
      expectedQueueIdentity: { currentJobId: null, wakeGeneration: 0 },
      error: { message: cancellationMessage },
    });
  });

  it('routes a cancellation that wins the register recheck through central terminal settlement', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce(queuedRun)
      .mockResolvedValueOnce({
        ...queuedRun,
        cancelRequestedAt: new Date(),
      });

    const settleTerminalRun = vi.fn().mockResolvedValue({
      outcome: 'won' as const,
    });

    const abort = new AbortController();
    const unregister = vi.fn();
    const tx = makeFakeTx();

    const { service, consumeSpy } = makeService(tx, {
      models: { createClient: vi.fn().mockReturnValue({}) },
      runExecution: {
        executeRun: unstubbed('executeRun'),
        settleTerminalRun,
      },
      aborts: {
        register: vi.fn().mockReturnValue(abort),
        unregister,
      },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler(job);

    expect(unregister).toHaveBeenCalledWith(job.runId, abort);
    expect(settleTerminalRun).toHaveBeenCalledWith({
      runId: job.runId,
      userId: job.userId,
      status: 'cancelled',
      runPayload: { status: 'cancelled', message: cancellationMessage },
      expectedQueueIdentity: { currentJobId: null, wakeGeneration: 0 },
      error: { message: cancellationMessage },
    });
  });

  it('routes a pickup failure through central terminal settlement, which refreshes search', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(queuedRun);

    const settleTerminalRun = vi.fn().mockResolvedValue({
      outcome: 'won' as const,
    });

    const unavailable = new ModelNotAvailableError(job.modelId);

    const aborts = new RunAbortRegistry();

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: {
        createClient: () => {
          throw unavailable;
        },
      },
      runExecution: {
        executeRun: unstubbed('executeRun'),
        settleTerminalRun,
      },
      aborts,
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler(job);

    expect(settleTerminalRun).toHaveBeenCalledWith({
      runId: job.runId,
      userId: job.userId,
      status: 'failed',
      runPayload: { status: 'failed', message: unavailable.message },
      expectedQueueIdentity: { currentJobId: null, wakeGeneration: 0 },
      error: { message: unavailable.message },
    });
    expect(aborts.executing()).not.toContainEqual({
      runId: job.runId,
      userId: job.userId,
    });
  });

  it('settles a compaction abort with the visible cancellation message', async () => {
    const compactionRun = { ...queuedRun, kind: 'compaction' as const };
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(
      compactionRun,
    );
    const abort = new AbortController();
    const settleTerminalRun = vi.fn().mockResolvedValue({ outcome: 'won' });

    const executeCompaction = vi.fn<CompactionRunService['execute']>(
      (_job, _client, _signal) => {
        abort.abort();

        return Promise.reject(new Error('worker cancelled'));
      },
    );

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: { createClient: vi.fn().mockReturnValue({}) },
      runExecution: {
        executeRun: unstubbed('executeRun'),
        settleTerminalRun,
      },
      aborts: {
        register: vi.fn().mockReturnValue(abort),
        unregister: vi.fn(),
      },
      compactionRun: { execute: executeCompaction },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler({
      runId: job.runId,
      chatId: job.chatId,
      userId: job.userId,
      modelId: job.modelId,
    });

    expect(executeCompaction).toHaveBeenCalledOnce();
    expect(settleTerminalRun).toHaveBeenCalledWith({
      runId: job.runId,
      userId: job.userId,
      status: 'cancelled',
      expectedQueueIdentity: { currentJobId: null, wakeGeneration: 0 },
      runPayload: { status: 'cancelled', message: 'Run was cancelled.' },
      error: { message: 'Run was cancelled.' },
    });
  });

  it('rethrows a compaction failure that was not caused by cancellation', async () => {
    const compactionRun = { ...queuedRun, kind: 'compaction' as const };
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(
      compactionRun,
    );
    const failure = new Error('compaction provider failed');
    const settleTerminalRun = vi.fn();

    const executeCompaction = vi
      .fn<CompactionRunService['execute']>()
      .mockRejectedValue(failure);

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: { createClient: vi.fn().mockReturnValue({}) },
      runExecution: {
        executeRun: unstubbed('executeRun'),
        settleTerminalRun,
      },
      aborts: new RunAbortRegistry(),
      compactionRun: { execute: executeCompaction },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await expect(
      handler({
        runId: job.runId,
        chatId: job.chatId,
        userId: job.userId,
        modelId: job.modelId,
      }),
    ).rejects.toBe(failure);
    expect(settleTerminalRun).not.toHaveBeenCalled();
  });

  it('settles an expired compaction abort with the timeout message', async () => {
    const compactionRun = { ...queuedRun, kind: 'compaction' as const };
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(
      compactionRun,
    );
    const abort = new AbortController();
    const settleTerminalRun = vi.fn().mockResolvedValue({ outcome: 'won' });

    const executeCompaction = vi.fn<CompactionRunService['execute']>(
      (_job, _client, _signal) => {
        abort.abort(RUN_TIMEOUT_ABORT_REASON);

        return Promise.reject(new Error('worker timed out'));
      },
    );

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      models: { createClient: vi.fn().mockReturnValue({}) },
      runExecution: {
        executeRun: unstubbed('executeRun'),
        settleTerminalRun,
      },
      aborts: {
        register: vi.fn().mockReturnValue(abort),
        unregister: vi.fn(),
      },
      compactionRun: { execute: executeCompaction },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await handler({
      runId: job.runId,
      chatId: job.chatId,
      userId: job.userId,
      modelId: job.modelId,
    });

    expect(settleTerminalRun).toHaveBeenCalledWith({
      runId: job.runId,
      userId: job.userId,
      status: 'expired',
      expectedQueueIdentity: { currentJobId: null, wakeGeneration: 0 },
      runPayload: {
        status: 'expired',
        message: 'Run timed out: exceeded its wall-clock budget.',
      },
      error: { message: 'Run timed out: exceeded its wall-clock budget.' },
    });
  });
});

const ONE_SECOND_MS = 1000;

describe('RunsWorkerService — the per-attempt execution limit (opt-in-run-limits D2)', () => {
  const job: RunJob & { userMessage: RunUserMessage } = {
    runId: 'run-execution-limit',
    chatId: 'chat-1',
    userId: 'owner-xyz',
    modelId: 'system:openai:gpt-5.4-mini',
    userMessage: {
      id: 'msg-1',
      seq: 1,
      parts: [{ type: 'text', text: 'Continue.' }],
    } satisfies RunUserMessage,
  };

  const queuedRun = {
    workspacePin: null,
    id: job.runId,
    kind: 'turn' as const,
    origin: 'owner' as const,
    messageId: job.userMessage.id,
    chatId: job.chatId,
    userId: job.userId,
    modelId: job.modelId,
    selector: job.modelId,
    selectedEffort: null,
    selectionRevision: null,
    activeAttemptId: null,
    completedAttemptId: null,
    turnToolAvailability: null,
    effort: null,
    permissionMode: 'default' as const,
    status: 'running_model' as const,
    cancelRequestedAt: null,
    startedAt: new Date(),
    finishedAt: null,
    error: null,
    workerId: null,
    createdAt: new Date(),
    followUpAction: null,
    sourceRunId: null,
    wakeGeneration: 0,
    currentJobId: null,
    awaiting: null,
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Runs one job to its in-flight point and returns the live abort spy. */
  async function armFor(timeoutSeconds: number | null): Promise<Mock> {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(queuedRun);
    const controller = new AbortController();
    const abort = vi.spyOn(controller, 'abort');

    const { service, consumeSpy } = makeService(makeFakeTx(), {
      timeoutSeconds,
      models: { createClient: vi.fn().mockReturnValue({}) },
      runExecution: {
        // Never settles: the run stays in flight while the timer runs.
        executeRun: vi.fn(() => new Promise<never>(() => {})),
        settleTerminalRun: vi
          .fn()
          .mockResolvedValue({ outcome: 'won' as const }),
      },
      aborts: {
        register: vi.fn().mockReturnValue(controller),
        unregister: vi.fn(),
      },
    });

    const handler = await captureRunsHandler(service, consumeSpy);
    void handler(job);
    await vi.waitFor(() => expect(abort).not.toHaveBeenCalled());

    return abort;
  }

  it('aborts with the budget reason at the configured budget', async () => {
    vi.useFakeTimers();
    const abort = await armFor(300);

    await vi.advanceTimersByTimeAsync(299_000);
    expect(abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(ONE_SECOND_MS);
    expect(abort).toHaveBeenCalledWith(RUN_TIMEOUT_ABORT_REASON);
  });

  it('aborts with the ceiling reason, not a budget, when no budget is configured', async () => {
    vi.useFakeTimers();
    const abort = await armFor(null);

    // A no-budget run is still ended — by the substrate's ceiling, well past
    // any budget an operator would have configured.
    await vi.advanceTimersByTimeAsync(RUN_EXECUTION_CEILING_SECONDS * 1000 - 1);
    expect(abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(ONE_SECOND_MS);
    expect(abort).toHaveBeenCalledWith(RUN_CEILING_ABORT_REASON);
  });
});

describe('RunsWorkerService — durable run-level failures', () => {
  const job: RunJob & { userMessage: RunUserMessage } = {
    runId: 'run-context-incompatible',
    chatId: 'chat-1',
    userId: 'owner-xyz',
    modelId: 'system:openai:gpt-5.4-mini',
    userMessage: {
      id: 'msg-1',
      seq: 1,
      parts: [{ type: 'text', text: 'Continue.' }],
    } satisfies RunUserMessage,
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('settles a durably recorded model-context incompatibility without asking the queue to retry', async () => {
    const run = {
      workspacePin: null,
      id: job.runId,
      kind: 'turn' as const,
      origin: 'owner' as const,
      messageId: job.userMessage.id,
      chatId: job.chatId,
      userId: job.userId,
      modelId: job.modelId,
      activeAttemptId: null,
      completedAttemptId: null,
      turnToolAvailability: null,
      effort: null,
      permissionMode: 'default' as const,
      status: 'queued',
      cancelRequestedAt: null,
      startedAt: null,
      finishedAt: null,
      error: null,
      workerId: null,
      createdAt: new Date(),
      followUpAction: null,
      sourceRunId: null,
      wakeGeneration: 0,
      currentJobId: null,
      awaiting: null,
      selector: job.modelId,
      selectedEffort: null,
      selectionRevision: null,
    } as const;

    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce(run)
      .mockResolvedValueOnce(run)
      .mockResolvedValueOnce({ ...run, status: 'failed' });
    const createClient = vi.fn().mockReturnValue({});

    const executeRun = vi
      .fn()
      .mockRejectedValue(
        new ModelContextExecutionError('snapshot tool declaration drifted'),
      );

    const abort = new AbortController();
    const unregister = vi.fn();
    const tx = makeFakeTx();

    const { service, consumeSpy } = makeService(tx, {
      models: { createClient },
      runExecution: {
        executeRun,
        settleTerminalRun: unstubbed('settleTerminalRun'),
      },
      aborts: {
        register: vi.fn().mockReturnValue(abort),
        unregister,
      },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await expect(handler(job)).resolves.toBeUndefined();

    expect(createClient).toHaveBeenCalledTimes(1);
    expect(executeRun).toHaveBeenCalledTimes(1);
    expect(unregister).toHaveBeenCalledWith(job.runId, abort);
  });

  it('rejects the queue job when model-context failure did not reach a durable terminal state', async () => {
    const run = {
      workspacePin: null,
      id: job.runId,
      kind: 'turn' as const,
      origin: 'owner' as const,
      chatId: job.chatId,
      messageId: job.userMessage.id,
      userId: job.userId,
      modelId: job.modelId,
      activeAttemptId: null,
      completedAttemptId: null,
      turnToolAvailability: null,
      effort: null,
      permissionMode: 'default' as const,
      status: 'queued' as const,
      cancelRequestedAt: null,
      startedAt: null,
      finishedAt: null,
      error: null,
      workerId: null,
      createdAt: new Date(),
      followUpAction: null,
      wakeGeneration: 0,
      currentJobId: null,
      awaiting: null,
      sourceRunId: null,
      selector: job.modelId,
      selectedEffort: null,
      selectionRevision: null,
    };

    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(run);

    const contextError = new ModelContextExecutionError(
      'snapshot tool declaration drifted',
    );

    const abort = new AbortController();
    const tx = makeFakeTx();

    const { service, consumeSpy } = makeService(tx, {
      models: {
        createClient: vi.fn().mockReturnValue({}),
      },
      runExecution: {
        executeRun: vi.fn().mockRejectedValue(contextError),
        settleTerminalRun: unstubbed('settleTerminalRun'),
      },
      aborts: {
        register: vi.fn().mockReturnValue(abort),
        unregister: vi.fn(),
      },
    });

    const handler = await captureRunsHandler(service, consumeSpy);

    await expect(handler(job)).rejects.toBe(contextError);
  });
});
