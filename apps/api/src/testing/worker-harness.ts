/**
 * Composite worker harness (durable-run-workers, task 7.0) — the prerequisite
 * for tasks 7.1-7.3/7.6/7.7: wires a REAL pg-boss `runs` queue + a live
 * `RunsWorkerService` (+ its `runs.dead` consumer) + `RunExecutionService` +
 * `TenantDbService` in ONE Nest DI graph, with a scripted fake model client
 * the test controls per-run (immediate completion, a delay, an infra throw,
 * or an indefinite hang that only reacts to abort).
 *
 * Reuses rather than reinvents:
 * - `WorkerModule` (apps/api/src/worker.module.ts) IS the composed graph —
 *   `QueueModule` + `RunWorkerModule` (RunsWorkerService, RunExecutionService,
 *   RunDispatchService) + `SearchModule` (inline reindex, 7.6) + `AuthModule`
 *   + the `DB_DEV` Drizzle connection — exactly what 7.0 asks for, so this
 *   harness boots WorkerModule itself rather than hand-composing a parallel
 *   module graph (worker.module.integration.test.ts already proves this composition boots
 *   headless and drains on shutdown; this harness reuses that proof).
 * - `waitFor`/`describeIfDb` conventions from `queue.integration.test.ts` /
 *   `src/testing/support.ts` (callers import waitFor themselves).
 * - The direct-instantiation-of-repos pattern from
 *   `active-runs.integration.test.ts` for seeding chat/message/run rows.
 * - The scripted `ModelClient`/`ModelSelectionValidator` doubles live in
 *   `scripted-model-client.ts`.
 *
 * TEST_DATABASE_URL/POSTGRES_URL-gated by the CALLER (this module has no
 * `describe` of its own — it is imported by the actual spec files).
 */

import { Test, type TestingModule } from '@nestjs/testing';
import { sql } from 'drizzle-orm';
import { type Sql } from 'postgres';

import { WorkerModule } from '../worker.module';
import { InstanceConfigService } from '../instance-config/instance-config.service';
import { type SteadConfig } from '../instance-config/stead-config';
import { BUILT_IN_DEFAULTS } from '../instance-config/stead-config-defaults';
import { ModelsService } from '../models/models.service';
import {
  RUN_MODEL_SWITCH_DECISION,
  type ModelSwitchDecision,
} from '../runs/run-execution.service';
import { TenantDbService, type Db } from '../db/tenant-db.service';
import { getRegisteredToolIds } from '../tools/registry';
import { type PermissionGroup } from '../tools/permissions/types';
import { type PermissionMode } from '../tools/permissions/permission-mode';
import { type EnqueueOptions, QUEUE, type Queue } from '../queue/queue';
import { ArtifactsRepository } from '../tools/artifacts/artifacts-repository';
import { ChatJobsRepository } from '../jobs/chat-jobs.repository';
import { type ChatJob, type RunKind, type RunOrigin } from '../db/schema';
import { CanonicalSearchCoverageService } from '../search/canonical-search-activation.service';
import { ChatsRepository, MessagesRepository } from '../chats/chats-repository';
import { type TextPart } from '../chats/context-builder';
import { RunDispatchService } from '../runs/run-dispatch.service';
import { type RunUserMessage } from '../runs/run-execution.service';
import { RUNS_QUEUE, type RunJob } from '../runs/run-queues';
import { RunsRepository } from '../runs/runs-repository';
import { ScriptedModelsService } from './scripted-model-client';

import { MachineConnector } from '../machines/machine-connector.service';
import { MachinesService } from '../machines/machines.service';
import { type MachinesConfig } from '../instance-config/machines-config';
import { type MachineTransportFactory } from '../machines/machine-transport';
import { machineFilesConnector } from './machine-files-peer';
// ---- Harness boot ----------------------------------------------------------

export type WorkerHarness = {
  moduleRef: TestingModule;
  tenantDb: TenantDbService;
  db: Db;
  models: ScriptedModelsService;
  queue: Queue;
  dispatch: RunDispatchService;
  close(): Promise<void>;
};

type DrizzleWithClient = Db & { $client: Sql };

type HarnessOverrides = {
  /**
   * The Machine this harness process hosts: `machines.local` and
   * `machines.default` under that name, answered by an in-process daemon peer.
   */
  localMachine?: string;
  /** Operator-configured Knowledge root, so `kb://` locators resolve in the
   *  worker exactly as they do in production. Absent leaves the capability
   *  unconfigured, and an absolute path fails closed as before. */
  knowledgeRoot?: string;
  /** Operator-configured skill source directories, so `skill://` locators
   *  resolve in the worker exactly as they do in production. */
  skillDirectories?: ReadonlyArray<string>;
  /**
   * Operator-configured Machines, so `machine://` locators resolve in the
   * worker exactly as they do in production. Absent leaves the feature off,
   * and a `machine://` locator stays an unknown scheme.
   */
  machines?: MachinesConfig;
  /**
   * A real local daemon connector for suites that need Machine jobs, rather
   * than the file-only scripted peer.
   */
  machineConnector?: MachineConnector;
  /**
   * Test seam for Machine links (the in-process protocol peer), so a suite
   * reaches a scripted daemon without SSH. Absent means real SSH links, which
   * no suite exercises today.
   */
  machineTransportFactory?: MachineTransportFactory;
  /** Deterministic pg-boss schema for restart/recovery integration tests. */
  queueSchema?: string;
  /** `null` boots a process that does not consume `runs`, like an API-only process. */
  runsConcurrency?: number | null;
  /** The operator's step cap per segment; absent keeps the built-in (none). */
  maxStepsPerRun?: number;
  /** Automatic failover policy used by production decision-provider tests. */
  failover?: SteadConfig['failover'];
  /** Role chain used by production decision-provider tests. */
  modelRoles?: SteadConfig['modelRoles'];
  /** Candidate billing metadata used by production decision-provider tests. */
  models?: SteadConfig['models'];
  /** Provider entries used by real ModelClient integration tests. */
  providers?: SteadConfig['providers'];
  /** Encryption keys used by stored-Credential worker tests. */
  credentialStore?: SteadConfig['credentialStore'];
  /** Maximum time a Run may wait for a provider quota reset. */
  quotaWaitMaxSeconds?: number;
  timeoutSeconds?: number;
  heartbeatSeconds?: number;
  /** Explicit tool rules used to configure the worker boot. */
  allowedTools?: ReadonlyArray<string>;
  /** Inject a decision for live model-switch scenarios. */
  modelSwitchDecision?: ModelSwitchDecision;
  /**
   * Configure the scripted model service after graph compilation but before
   * module initialization starts queue consumers.
   */
  beforeInit?: (models: ScriptedModelsService) => void;
  /**
   * Extra permission groups merged OVER the permissive allow-all this harness
   * grants every registered tool. Suites that must exercise a real permission
   * decision supply their own group here.
   */
  toolPermissions?: Record<string, PermissionGroup>;
};

/** Merges one boot's `bootWorkerHarness` overrides onto the built-in defaults. */
function resolveHarnessConfig(overrides: HarnessOverrides = {}): SteadConfig {
  // There is no runtime built-in policy, so the harness grants a permissive
  // allow-all group for every registered tool plus the seeded tool ids. These
  // acceptance suites prove execution/recovery, not permission decisions.
  const permissions: Record<string, PermissionGroup> = {};

  for (const id of [
    ...getRegisteredToolIds(),
    ...(overrides.allowedTools ?? []),
  ]) {
    permissions[id] = { allow: true };
  }

  const { runs: defaultRuns, ...withoutRuns } = BUILT_IN_DEFAULTS.workers.all;

  const machines =
    overrides.machines ??
    (overrides.localMachine === undefined
      ? undefined
      : {
          local: overrides.localMachine,
          default: overrides.localMachine,
          hosts: { [overrides.localMachine]: {} },
        });

  return {
    ...BUILT_IN_DEFAULTS,
    ...(overrides.failover !== undefined && {
      failover: overrides.failover,
    }),
    ...(overrides.modelRoles !== undefined && {
      modelRoles: overrides.modelRoles,
    }),
    ...(overrides.models !== undefined && { models: overrides.models }),
    ...(overrides.providers !== undefined && {
      providers: overrides.providers,
    }),
    ...(overrides.credentialStore !== undefined && {
      credentialStore: overrides.credentialStore,
    }),
    ...(machines !== undefined && { machines }),
    tools: {
      ...BUILT_IN_DEFAULTS.tools,
      allowed: [...(overrides.allowedTools ?? [])],
      ...(overrides.maxStepsPerRun !== undefined && {
        maxStepsPerRun: overrides.maxStepsPerRun,
      }),
      permissions: { ...permissions, ...overrides.toolPermissions },
    },
    knowledge: {
      ...BUILT_IN_DEFAULTS.knowledge,
      ...(overrides.knowledgeRoot !== undefined && {
        root: overrides.knowledgeRoot,
      }),
    },
    skills: {
      directories:
        overrides.skillDirectories ?? BUILT_IN_DEFAULTS.skills.directories,
    },
    runs: {
      ...BUILT_IN_DEFAULTS.runs,
      quotaWaitMaxSeconds:
        overrides.quotaWaitMaxSeconds ??
        BUILT_IN_DEFAULTS.runs.quotaWaitMaxSeconds,
      timeoutSeconds:
        overrides.timeoutSeconds ?? BUILT_IN_DEFAULTS.runs.timeoutSeconds,
      heartbeatSeconds:
        overrides.heartbeatSeconds ?? BUILT_IN_DEFAULTS.runs.heartbeatSeconds,
    },
    workers: {
      ...BUILT_IN_DEFAULTS.workers,
      all:
        overrides.runsConcurrency === null
          ? withoutRuns
          : {
              ...withoutRuns,
              runs: overrides.runsConcurrency ?? defaultRuns,
            },
    },
  };
}

/**
 * Boots WorkerModule as a headless Nest graph (moduleRef.init(), no HTTP —
 * same shape as `worker.module.integration.test.ts`) against a REAL Postgres, with:
 * - ModelsService replaced by a ScriptedModelsService the test scripts per run
 * - InstanceConfigService replaced by a plain config object so the test can
 *   set `runs.timeoutSeconds`/`heartbeatSeconds` and the `all` profile's
 *   `runs` concurrency without an on-disk stead.config.json
 *
 * A unique PGBOSS_SCHEMA per boot avoids cross-suite job-stealing on a shared
 * Postgres (same rationale as worker.module.integration.test.ts / queue.module.ts).
 */
export async function bootWorkerHarness(
  overrides?: HarnessOverrides,
): Promise<WorkerHarness> {
  // WorkerModule's database providers and PgBossModule read POSTGRES_URL
  // directly (getOrThrow), not TEST_DATABASE_URL — mirror worker.module.integration.test.ts's
  // own setup rather than relying on POSTGRES_URL being ambient in the
  // caller's shell (it must not be a hard requirement for callers gated only
  // on TEST_DATABASE_URL, e.g. a bare test:integration run).
  //
  // UNCONDITIONAL, like worker.module.integration.test.ts: ConfigModule.forRoot has
  // already leaked a developer's .env.local POSTGRES_URL (the DEV database)
  // into process.env by the time this runs, so a `!process.env.POSTGRES_URL`
  // guard would silently point the whole harness at the dev database instead
  // of the provisioned test one.
  if (process.env.TEST_DATABASE_URL) {
    process.env.POSTGRES_URL = process.env.TEST_DATABASE_URL;
  }

  process.env.PGBOSS_SCHEMA =
    overrides?.queueSchema ??
    `${process.env.STEAD_TEST_SCHEMA_PREFIX ?? 'stead_t'}_wh_${Math.random().toString(36).slice(2, 8)}`;

  const models = new ScriptedModelsService();
  const config = resolveHarnessConfig(overrides);

  let builder = Test.createTestingModule({ imports: [WorkerModule] })
    .overrideProvider(ModelsService)
    .useValue(models)
    .overrideProvider(InstanceConfigService)
    .useValue({ config });

  if (overrides?.modelSwitchDecision !== undefined) {
    builder = builder
      .overrideProvider(RUN_MODEL_SWITCH_DECISION)
      .useValue(overrides.modelSwitchDecision);
  }

  const machines = config.machines;
  let connector: MachineConnector | undefined;

  if (overrides?.machineConnector !== undefined) {
    if (overrides.machineTransportFactory !== undefined) {
      throw new Error(
        'bootWorkerHarness: machineConnector and machineTransportFactory cannot both be set',
      );
    }

    connector = overrides.machineConnector;
  } else if (overrides?.machineTransportFactory !== undefined) {
    // A Machine suite injects its scripted transport; the production module
    // would otherwise open SSH to a configured destination.
    if (machines === undefined) {
      throw new Error(
        'bootWorkerHarness: machineTransportFactory requires machines config',
      );
    }

    connector = new MachineConnector({
      machines,
      hubVersion: 'stead-harness',
      bindIdentity: () => Promise.resolve('match'),
      transportFactory: overrides.machineTransportFactory,
      handshakeTimeoutMs: 2000,
    });
  } else if (
    overrides?.machines === undefined &&
    machines?.local !== undefined
  ) {
    // A suite that only names its own Machine asks for an in-process host: the
    // real daemon serves that Machine's files and grep, so the suite exercises
    // the wire a running process sees.
    connector = machineFilesConnector({ name: machines.local });
  }

  if (connector !== undefined) {
    // The connector is the only provider overridden, plus a status double that
    // reads no database row: `machineStatus.list` is the `machine://` listing
    // read, and the prepared Runs under test narrate availability themselves.
    builder = builder
      .overrideProvider(MachineConnector)
      .useValue(connector)
      .overrideProvider(MachinesService)
      .useValue({ list: () => Promise.resolve(connector.names()) });
  }

  builder = builder
    // Execution harnesses isolate the worker loop, not fleet-wide projection
    // admission; dedicated boot tests exercise the real coverage gate.
    .overrideProvider(CanonicalSearchCoverageService)
    .useValue({ assertReady: () => Promise.resolve() });
  const moduleRef = await builder.compile();

  overrides?.beforeInit?.(models);

  await moduleRef.init();

  const tenantDb = moduleRef.get(TenantDbService, { strict: false });
  const db = moduleRef.get<DrizzleWithClient>('DB_DEV', { strict: false });
  const queue = moduleRef.get<Queue>(QUEUE, { strict: false });
  const dispatch = moduleRef.get(RunDispatchService, { strict: false });

  return {
    moduleRef,
    tenantDb,
    db,
    models,
    queue,
    dispatch,
    async close() {
      // Graceful drain (design D5): close() runs onModuleDestroy, which triggers
      // nestjs-pgboss's boss.stop({ graceful }) — stops fetching and awaits
      // in-flight handlers.
      await moduleRef.close();
      await db.$client.end();
    },
  };
}

// ---- Fixtures --------------------------------------------------------------

/** Insert a bare `users` row (FK target for chats/messages/runs), like active-runs.integration.test.ts. */
export async function createUser(db: Db, tag: string): Promise<string> {
  const id = crypto.randomUUID();
  await db.execute(
    sql`INSERT INTO users (id, name, email) VALUES (${id}, ${'Harness User'}, ${`harness-${tag}-${id}@test.com`})`,
  );

  return id;
}

/**
 * Seed a chat + user message + run row in one transaction (mirrors
 * ChatLoopService.persistUserMessageAndRun's shape, minus the queue
 * dispatch/single-flight retry — callers that need to exercise the
 * unique-violation path do so explicitly). Pass `chatId` to add a second
 * message+run to an EXISTING chat (e.g. to attempt violating single-flight).
 */
export async function seedRun(input: {
  tenantDb: TenantDbService;
  userId: string;
  modelId: string;
  text?: string;
  chatId?: string;
  /** Optional role selector stored directly on the Run. */
  selector?: string;
  /** D10 test support for agent Runs inserted without an agent producer. */
  origin?: RunOrigin;
  /** Insert a compaction Run directly for D11 coverage. */
  kind?: RunKind;
  /** Persisted on the run exactly as the accepting API would have stored it. */
  effort?: string;
  /** Persisted on the run exactly as the accepting API would have stored it. */
  permissionMode?: PermissionMode;
}): Promise<{
  chatId: string;
  runId: string;
  userMessage: RunUserMessage;
}> {
  const chatId = input.chatId ?? crypto.randomUUID();

  return input.tenantDb.runAs(input.userId, async (tx) => {
    if (!input.chatId) {
      await new ChatsRepository(tx).createIfAbsent({
        id: chatId,
        ownerUserId: input.userId,
        // Non-null title: sidesteps the post-completion title-generation
        // model call (untitled-gate in RunExecutionService.onFinish) so the
        // scripted model doesn't need a behavior registered for it.
        title: 'Harness chat',
      });
    }

    const parts: Array<TextPart> = [
      { type: 'text', text: input.text ?? 'hello' },
    ];

    const message = await new MessagesRepository(tx).create({
      chatId,
      role: 'user',
      senderUserId: input.userId,
      parts,
    });

    const run = await new RunsRepository(tx).create({
      chatId,
      messageId: message.id,
      userId: input.userId,
      modelId: input.modelId,
      ...(input.selector !== undefined && { selector: input.selector }),
      ...(input.kind !== undefined && { kind: input.kind }),
      ...(input.origin !== undefined && { origin: input.origin }),
      ...(input.effort !== undefined && { effort: input.effort }),
      ...(input.permissionMode !== undefined && {
        permissionMode: input.permissionMode,
      }),
    });

    return {
      chatId,
      runId: run.id,
      userMessage: {
        id: message.id,
        seq: message.seq,
        parts,
      },
    };
  });
}

/** Seed the live Chat job used to suspend a seeded Run in integration tests. */
export async function seedLiveChatJob(input: {
  tx: Db;
  userId: string;
  modelId: string;
  run: { chatId: string; runId: string };
}): Promise<ChatJob> {
  const seq = await new ArtifactsRepository(input.tx).nextSeq(
    input.run.chatId,
    input.userId,
  );

  if (seq === undefined) throw new Error('The Chat cannot store a job.');

  const daemonInstanceId = crypto.randomUUID();
  const daemonJobId = crypto.randomUUID();

  return new ChatJobsRepository(input.tx).insert({
    chatId: input.run.chatId,
    ownerUserId: input.userId,
    kind: 'bash',
    seq,
    runId: input.run.runId,
    toolCallId: `wait-${crypto.randomUUID()}`,
    machineName: 'test-machine',
    daemonInstanceId,
    daemonJobId,
    startedAt: new Date(),
    outputs: ['stdout', 'stderr'],
    artifactReadable: false,
    settings: { selector: input.modelId, permissionMode: 'default' },
  });
}

/** Enqueue a seeded run onto the real `runs` queue, with optional per-job EnqueueOptions overrides (e.g. a fast retryLimit for the retry-exhaustion test). */
export async function dispatchRun(input: {
  queue: Queue;
  chatId: string;
  runId: string;
  userId: string;
  modelId: string;
  userMessage: RunUserMessage;
  enqueueOptions?: EnqueueOptions;
}): Promise<string | null> {
  const job: RunJob = {
    runId: input.runId,
    chatId: input.chatId,
    userId: input.userId,
    modelId: input.modelId,
    userMessage: input.userMessage,
  };

  return input.queue.enqueue(RUNS_QUEUE, job, input.enqueueOptions);
}

/**
 * `seedRun` immediately followed by `dispatchRun` for that same run — the
 * pattern most call sites want (seed one run, enqueue it, done). Callers that
 * need to seed several runs before dispatching any of them (e.g. to measure
 * wall-clock time starting only at dispatch) should keep calling `seedRun`/
 * `dispatchRun` directly instead.
 */
export async function seedAndDispatchRun(
  harness: Pick<WorkerHarness, 'tenantDb' | 'queue'>,
  input: {
    userId: string;
    modelId: string;
    text?: string;
    chatId?: string;
    /** Persisted on the run exactly as the accepting API would have stored it. */
    effort?: string;
    /** Persisted on the run exactly as the accepting API would have stored it. */
    permissionMode?: PermissionMode;
    enqueueOptions?: EnqueueOptions;
  },
): Promise<{
  chatId: string;
  runId: string;
  userMessage: RunUserMessage;
}> {
  const seed = await seedRun({
    tenantDb: harness.tenantDb,
    userId: input.userId,
    modelId: input.modelId,
    text: input.text,
    chatId: input.chatId,
    ...(input.effort !== undefined && { effort: input.effort }),
    ...(input.permissionMode !== undefined && {
      permissionMode: input.permissionMode,
    }),
  });

  await dispatchRun({
    queue: harness.queue,
    chatId: seed.chatId,
    runId: seed.runId,
    userId: input.userId,
    modelId: input.modelId,
    userMessage: seed.userMessage,
    enqueueOptions: input.enqueueOptions,
  });

  return seed;
}
