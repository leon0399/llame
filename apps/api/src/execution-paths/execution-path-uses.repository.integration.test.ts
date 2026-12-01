import { drizzle } from 'drizzle-orm/postgres-js';
import postgres, { type Sql, type TransactionSql } from 'postgres';

import { TenantDbService } from '../db/tenant-db.service';
import { tryExecutionPathLock } from './execution-path-lock';
import {
  ExecutionPathConflictError,
  ExecutionPathLockBusyError,
  ExecutionPathUsesRepository,
} from './execution-path-uses.repository';

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl)
  throw new Error('Execution-path use tests require TEST_DATABASE_URL');

const MACHINE_INSTANCE_ID = crypto.randomUUID();
const MACHINE_NAME = 'fixture';

type Fixture = {
  readonly owner: string;
  readonly chat: string;
  readonly run: string;
  readonly terminalRun: string;
  readonly otherRun: string;
  readonly job: string;
  readonly repository: string;
  readonly checkout: string;
  readonly removal: string;
};

function fixture(owner: string): Fixture {
  return {
    owner,
    chat: crypto.randomUUID(),
    run: crypto.randomUUID(),
    terminalRun: crypto.randomUUID(),
    otherRun: crypto.randomUUID(),
    job: crypto.randomUUID(),
    repository: crypto.randomUUID(),
    checkout: crypto.randomUUID(),
    removal: crypto.randomUUID(),
  };
}

describe('ExecutionPathUsesRepository', () => {
  let client: Sql;
  let tenants: TenantDbService;
  const owner = crypto.randomUUID();
  const otherOwner = crypto.randomUUID();

  const asOwner = <T>(
    userId: string,
    work: (tx: TransactionSql) => Promise<T>,
  ) =>
    client.begin(async (tx) => {
      await tx`select set_config('app.current_user_id', ${userId}, true)`;

      return work(tx);
    });

  async function seed(input: Fixture): Promise<void> {
    await asOwner(input.owner, async (tx) => {
      await tx`insert into chats (id, owner_user_id)
        values (${input.chat}, ${input.owner})`;
      await tx`insert into runs
        (id, chat_id, user_id, model_id, selector, status)
        values
          (${input.run}, ${input.chat}, ${input.owner}, 'fixture', 'fixture', 'queued'),
          (${input.terminalRun}, ${input.chat}, ${input.owner}, 'fixture', 'fixture', 'completed'),
          (${input.otherRun}, ${input.chat}, ${input.owner}, 'fixture', 'fixture', 'completed')`;
      await tx`insert into chat_jobs
        (id, chat_id, owner_user_id, kind, seq, run_id, tool_call_id,
         machine_name, daemon_instance_id, daemon_job_id, outputs,
         artifact_readable, settings)
        values
          (${input.job}, ${input.chat}, ${input.owner}, 'bash', 1, ${input.otherRun},
           'fixture-job-call', ${MACHINE_NAME}, ${MACHINE_INSTANCE_ID},
           ${`daemon-${input.job}`}, '{}', false,
           ${JSON.stringify({ selector: 'fixture', permissionMode: 'default' })}::jsonb)`;
      await tx`insert into repositories (id, owner_user_id, display_name)
        values (${input.repository}, ${input.owner}, 'fixture')`;
      await tx`insert into checkouts
        (id, owner_user_id, repository_id, executor_id, path, kind, origin)
        values (${input.checkout}, ${input.owner}, ${input.repository},
          ${MACHINE_NAME}, '/target', 'main', 'registered')`;
    });
  }

  async function cleanup(userId: string): Promise<void> {
    await asOwner(userId, async (tx) => {
      await tx`delete from execution_path_uses`;
      await tx`delete from checkout_removal_operations`;
      await tx`delete from chat_jobs`;
      await tx`delete from checkouts`;
      await tx`delete from repositories`;
      await tx`delete from chats`;
    });
  }

  beforeAll(async () => {
    client = postgres(databaseUrl, { max: 4 });
    tenants = new TenantDbService(drizzle({ client }));
    await client`insert into users (id, name) values (${owner}, 'Execution owner'), (${otherOwner}, 'Other owner')`;
  });

  afterEach(async () => {
    await cleanup(owner);
    await cleanup(otherOwner);
  });

  afterAll(async () => {
    await client`delete from users where id in (${owner}, ${otherOwner})`;
    await client.end();
  });

  it('admits a run root only while its owner Chat and Run are nonterminal', async () => {
    const input = fixture(owner);
    await seed(input);

    const use = await tenants.runAs(owner, (tx) =>
      new ExecutionPathUsesRepository(tx).begin({
        id: crypto.randomUUID(),
        ownerUserId: owner,
        chatId: input.chat,
        runId: input.run,
        source: { kind: 'run_root' },
        machineName: MACHINE_NAME,
        machineInstanceId: MACHINE_INSTANCE_ID,
        canonicalPath: '/workspace',
      }),
    );

    expect(use).toMatchObject({
      ownerUserId: owner,
      runId: input.run,
      kind: 'run_root',
      state: 'pending',
      toolCallId: null,
      jobId: null,
    });

    await expect(
      tenants.runAs(owner, (tx) =>
        new ExecutionPathUsesRepository(tx).begin({
          id: crypto.randomUUID(),
          ownerUserId: owner,
          chatId: input.chat,
          runId: input.terminalRun,
          source: { kind: 'run_root' },
          machineName: MACHINE_NAME,
          machineInstanceId: MACHINE_INSTANCE_ID,
          canonicalPath: '/terminal',
        }),
      ),
    ).rejects.toBeInstanceOf(ExecutionPathConflictError);
  });

  it('admits and settles a chat_creation use without a Run', async () => {
    const input = fixture(owner);
    await seed(input);

    const use = await tenants.runAs(owner, (tx) =>
      new ExecutionPathUsesRepository(tx).beginChatCreation({
        id: crypto.randomUUID(),
        ownerUserId: owner,
        chatId: input.chat,
        machineName: MACHINE_NAME,
        machineInstanceId: MACHINE_INSTANCE_ID,
        canonicalPath: '/creation',
      }),
    );

    expect(use).toMatchObject({
      ownerUserId: owner,
      chatId: input.chat,
      runId: null,
      kind: 'chat_creation',
      state: 'pending',
    });

    const admitted = await tenants.runAs(owner, (tx) =>
      new ExecutionPathUsesRepository(tx).admitChatCreation({
        ownerUserId: owner,
        useId: use.id,
        machineName: MACHINE_NAME,
        machineInstanceId: MACHINE_INSTANCE_ID,
        daemonEpoch: crypto.randomUUID(),
        evidenceId: crypto.randomUUID(),
      }),
    );

    expect(admitted.state).toBe('admitted');

    await tenants.runAs(owner, (tx) =>
      new ExecutionPathUsesRepository(tx).settleChatCreation({
        ownerUserId: owner,
        useId: use.id,
      }),
    );

    await expect(
      asOwner(
        owner,
        (tx) =>
          tx`select id from execution_path_uses where id = ${use.id} and state = 'settled'`,
      ),
    ).resolves.toHaveLength(1);
  });

  it('does not disclose or admit another owners Run', async () => {
    const input = fixture(owner);
    await seed(input);

    await expect(
      tenants.runAs(otherOwner, (tx) =>
        new ExecutionPathUsesRepository(tx).begin({
          id: crypto.randomUUID(),
          ownerUserId: otherOwner,
          chatId: input.chat,
          runId: input.run,
          source: { kind: 'run_root' },
          machineName: MACHINE_NAME,
          machineInstanceId: MACHINE_INSTANCE_ID,
          canonicalPath: '/foreign',
        }),
      ),
    ).rejects.toBeInstanceOf(ExecutionPathConflictError);
  });

  it('rejects a background job that belongs to another Run', async () => {
    const input = fixture(owner);
    await seed(input);

    await expect(
      tenants.runAs(owner, (tx) =>
        new ExecutionPathUsesRepository(tx).begin({
          id: crypto.randomUUID(),
          ownerUserId: owner,
          chatId: input.chat,
          runId: input.run,
          source: {
            kind: 'background_job',
            toolCallId: 'wrong-run-call',
            jobId: input.job,
          },
          machineName: MACHINE_NAME,
          machineInstanceId: MACHINE_INSTANCE_ID,
          canonicalPath: '/workspace',
        }),
      ),
    ).rejects.toBeInstanceOf(ExecutionPathConflictError);
  });

  it('rolls back a pending use when the privileged conflict check finds protected work', async () => {
    const input = fixture(owner);
    const foreign = fixture(otherOwner);
    await seed(input);
    await seed(foreign);

    await asOwner(otherOwner, async (tx) => {
      await tx`insert into checkout_removal_operations
        (id, owner_user_id, checkout_id, machine_name, machine_instance_id,
         canonical_path, force)
        values (${foreign.removal}, ${otherOwner}, ${foreign.checkout},
          ${MACHINE_NAME}, ${MACHINE_INSTANCE_ID}, '/workspace', false)`;
    });

    const useId = crypto.randomUUID();
    await expect(
      tenants.runAs(owner, (tx) =>
        new ExecutionPathUsesRepository(tx).begin({
          id: useId,
          ownerUserId: owner,
          chatId: input.chat,
          runId: input.run,
          source: { kind: 'run_root' },
          machineName: MACHINE_NAME,
          machineInstanceId: MACHINE_INSTANCE_ID,
          canonicalPath: '/workspace/child',
        }),
      ),
    ).rejects.toBeInstanceOf(ExecutionPathConflictError);

    await expect(
      asOwner(owner, (tx) => tx`select id from execution_path_uses`),
    ).resolves.toEqual([]);
  });

  it('requires the current daemon acknowledgement before admission', async () => {
    const input = fixture(owner);
    await seed(input);
    const useId = crypto.randomUUID();

    await tenants.runAs(owner, (tx) =>
      new ExecutionPathUsesRepository(tx).begin({
        id: useId,
        ownerUserId: owner,
        chatId: input.chat,
        runId: input.run,
        source: { kind: 'native_attempt', toolCallId: 'fixture-call' },
        machineName: MACHINE_NAME,
        machineInstanceId: MACHINE_INSTANCE_ID,
        canonicalPath: '/workspace',
      }),
    );

    const admitted = await tenants.runAs(owner, (tx) =>
      new ExecutionPathUsesRepository(tx).admit({
        ownerUserId: owner,
        useId,
        machineName: MACHINE_NAME,
        machineInstanceId: MACHINE_INSTANCE_ID,
        daemonEpoch: crypto.randomUUID(),
        evidenceId: crypto.randomUUID(),
      }),
    );

    expect(admitted.state).toBe('admitted');
    expect(admitted.evidenceId).not.toBeNull();
  });

  it('keeps an unknown use protected and settles it only by exact id', async () => {
    const input = fixture(owner);
    await seed(input);
    const useId = crypto.randomUUID();
    const epoch = crypto.randomUUID();
    const evidence = crypto.randomUUID();

    await tenants.runAs(owner, async (tx) => {
      const repository = new ExecutionPathUsesRepository(tx);
      await repository.begin({
        id: useId,
        ownerUserId: owner,
        chatId: input.chat,
        runId: input.run,
        source: { kind: 'native_attempt', toolCallId: 'fixture-call' },
        machineName: MACHINE_NAME,
        machineInstanceId: MACHINE_INSTANCE_ID,
        canonicalPath: '/workspace',
      });
      await repository.admit({
        ownerUserId: owner,
        useId,
        machineName: MACHINE_NAME,
        machineInstanceId: MACHINE_INSTANCE_ID,
        daemonEpoch: epoch,
        evidenceId: evidence,
      });
      await expect(
        repository.markUnknown({ ownerUserId: owner, useId }),
      ).resolves.toMatchObject({
        state: 'unknown',
        daemonEpoch: epoch,
        evidenceId: evidence,
      });
    });

    await tenants.runAs(owner, async (tx) => {
      const repository = new ExecutionPathUsesRepository(tx);
      await expect(
        repository.settle({ ownerUserId: owner, useId }),
      ).resolves.toMatchObject({
        state: 'settled',
        daemonEpoch: epoch,
        evidenceId: evidence,
      });
      await expect(
        repository.markUnknown({ ownerUserId: owner, useId }),
      ).resolves.toMatchObject({ state: 'settled' });
    });

    await expect(
      tenants.runAs(otherOwner, (tx) =>
        new ExecutionPathUsesRepository(tx).settle({
          ownerUserId: otherOwner,
          useId,
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it('fails generically when the Machine lock is busy', async () => {
    const input = fixture(owner);
    await seed(input);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const blocker = tenants.runAs(owner, async (tx) => {
      expect(await tryExecutionPathLock(tx, MACHINE_INSTANCE_ID)).toBe(true);

      entered.resolve();
      await release.promise;
    });

    void blocker.catch(entered.reject);

    try {
      await entered.promise;
      await expect(
        tenants.runAs(owner, (tx) =>
          new ExecutionPathUsesRepository(tx).begin({
            id: crypto.randomUUID(),
            ownerUserId: owner,
            chatId: input.chat,
            runId: input.run,
            source: { kind: 'run_root' },
            machineName: MACHINE_NAME,
            machineInstanceId: MACHINE_INSTANCE_ID,
            canonicalPath: '/workspace',
          }),
        ),
      ).rejects.toBeInstanceOf(ExecutionPathLockBusyError);
    } finally {
      release.resolve();
      await blocker;
    }
  });
});
