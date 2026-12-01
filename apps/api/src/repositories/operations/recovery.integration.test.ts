import postgres, { type Sql } from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { eq } from 'drizzle-orm';

import {
  chatCreationRecords,
  chats,
  executionPathUses,
  runs,
  users,
  type ChatCreationAttempt,
} from '../../db/schema';
import { TenantDbService } from '../../db/tenant-db.service';
import { asDouble } from '../../testing/support';
import { ExecutorGit } from '../../machines/executor-git.service';
import { MachineConnector } from '../../machines/machine-connector.service';
import { MachineBindingsRepository } from '../../machines/machine-bindings.repository';
import { OperatorRecoveryRepository } from './operator-recovery.repository';
import {
  OperatorRecoveryService,
  type RecoveryDependencies,
} from './recovery.service';

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl)
  throw new Error('Operator recovery tests require TEST_DATABASE_URL');

const machineName = 'fixture';

type Fixture = {
  readonly owner: string;
  readonly chat: string;
  readonly use: string;
  readonly run: string;
  readonly machineInstanceId: string;
};

type RecoveryFixture = {
  readonly service: OperatorRecoveryService;
  readonly release: ReturnType<typeof vi.fn>;
};

function fixture(): Fixture {
  return {
    owner: crypto.randomUUID(),
    chat: crypto.randomUUID(),
    use: crypto.randomUUID(),
    run: crypto.randomUUID(),
    machineInstanceId: crypto.randomUUID(),
  };
}

describe('operator recovery against PostgreSQL', () => {
  let client: Sql;
  let tenants: TenantDbService;
  let input: Fixture;

  beforeAll(() => {
    client = postgres(databaseUrl, { max: 4 });
    tenants = new TenantDbService(drizzle({ client }));
  });

  beforeEach(async () => {
    input = fixture();

    const attempt: ChatCreationAttempt = {
      createdAt: new Date().toISOString(),
      decisions: [
        {
          path: 'machine://fixture/main',
          decision: {
            policyId: 'fixture',
            decision: 'allow',
            reason: 'matched_allow',
            reference: null,
          },
        },
      ],
      worktreeDirectory: 'machine://fixture/target',
    };

    await drizzle({ client })
      .insert(users)
      .values({ id: input.owner, name: 'Recovery fixture' });
    await tenants.runAs(input.owner, async (tx) => {
      await tx.insert(chats).values({
        id: input.chat,
        ownerUserId: input.owner,
      });
      await tx.insert(chatCreationRecords).values({
        ownerUserId: input.owner,
        chatId: input.chat,
        attempts: [attempt],
      });
      await tx.insert(executionPathUses).values({
        id: input.use,
        ownerUserId: input.owner,
        runId: null,
        chatId: input.chat,
        kind: 'chat_creation',
        machineName,
        machineInstanceId: input.machineInstanceId,
        canonicalPath: '/fixture/target',
        daemonEpoch: crypto.randomUUID(),
        evidenceId: crypto.randomUUID(),
        state: 'unknown',
      });
    });
  });

  afterEach(async () => {
    await tenants.runAs(input.owner, async (tx) => {
      await tx.delete(executionPathUses);
      await tx.delete(runs);
      await tx.delete(chatCreationRecords);
      await tx.delete(chats);
    });
    await drizzle({ client }).delete(users).where(eq(users.id, input.owner));
  });

  afterAll(async () => {
    await client.end();
  });

  function service(
    overrides: {
      readonly inspect?: ExecutorGit['inspectWorktreeRemoval'];
    } = {},
  ): RecoveryFixture {
    const release = vi.fn().mockResolvedValue({
      result: { case: 'released', value: {} },
    });

    const session = asDouble<
      Awaited<ReturnType<MachineConnector['executionPathsClient']>>
    >({
      instanceId: input.machineInstanceId,
      callOptions: () => ({}),
      client: { releaseExecutionPathUse: release },
    });

    const executors = asDouble<ExecutorGit>({
      executorPath: vi.fn().mockReturnValue('/fixture/target'),
      inspectWorktreeRemoval:
        overrides.inspect ??
        vi.fn().mockResolvedValue({
          status: 'ok',
          directory: 'present',
          registration: 'present',
        }),
      worktreeRemovalOutcome: vi.fn(),
    });

    const deps: RecoveryDependencies = {
      tenantDb: tenants,
      owners: new OperatorRecoveryRepository(drizzle({ client })),
      bindings: asDouble<MachineBindingsRepository>({
        findInstanceId: vi.fn().mockResolvedValue(input.machineInstanceId),
      }),
      machines: asDouble<MachineConnector>({
        executionPathsClient: vi.fn().mockResolvedValue(session),
        jobsClient: vi.fn(),
      }),
      executors,
    };

    return { service: new OperatorRecoveryService(deps), release };
  }

  it('settles a chat_creation use after read-only inspection and fences', async () => {
    const current = service();

    await expect(
      current.service.recover(
        {
          kind: 'use',
          id: input.use,
          confirmedQuiescent: true,
        },
        'fixture-operator',
      ),
    ).resolves.toBeUndefined();

    const [use] = await tenants.runAs(input.owner, (tx) =>
      tx
        .select()
        .from(executionPathUses)
        .where(eq(executionPathUses.id, input.use)),
    );

    expect(use).toMatchObject({
      id: input.use,
      kind: 'chat_creation',
      state: 'settled',
      attestedBy: 'fixture-operator',
    });
    expect(current.release).toHaveBeenCalledOnce();
  });

  it('retains a chat_creation use when a Run is active for the Chat', async () => {
    await tenants.runAs(input.owner, (tx) =>
      tx.insert(runs).values({
        id: input.run,
        chatId: input.chat,
        userId: input.owner,
        modelId: 'fixture',
        selector: 'fixture',
        status: 'queued',
      }),
    );
    const current = service();

    await expect(
      current.service.recover(
        {
          kind: 'use',
          id: input.use,
          confirmedQuiescent: true,
        },
        'fixture-operator',
      ),
    ).rejects.toThrow('Recovery found an active Run for the Chat.');

    const [use] = await tenants.runAs(input.owner, (tx) =>
      tx
        .select()
        .from(executionPathUses)
        .where(eq(executionPathUses.id, input.use)),
    );

    expect(use).toMatchObject({ id: input.use, state: 'unknown' });
    expect(current.release).not.toHaveBeenCalled();
  });
});
