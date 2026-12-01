import postgres, { type Sql, type TransactionSql } from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { OperatorRecoveryRepository } from '../repositories/operations/operator-recovery.repository';

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl)
  throw new Error('Recovery lookup tests require TEST_DATABASE_URL');

describe('operator execution-path lookup', () => {
  let client: Sql;
  const owner = crypto.randomUUID();
  const chat = crypto.randomUUID();
  const run = crypto.randomUUID();
  const use = crypto.randomUUID();
  const repository = crypto.randomUUID();
  const main = crypto.randomUUID();
  const checkout = crypto.randomUUID();
  const removal = crypto.randomUUID();

  const asOwner = <T>(work: (tx: TransactionSql) => Promise<T>) =>
    client.begin(async (tx) => {
      await tx`select set_config('app.current_user_id', ${owner}, true)`;

      return work(tx);
    });

  beforeAll(async () => {
    client = postgres(databaseUrl, { max: 1 });
    await client`insert into users (id, name) values (${owner}, 'Recovery fixture')`;
    await asOwner(async (tx) => {
      await tx`insert into chats (id, owner_user_id) values (${chat}, ${owner})`;
      await tx`insert into runs (id, chat_id, user_id, model_id, selector, status) values (${run}, ${chat}, ${owner}, 'fixture', 'fixture', 'completed')`;
      await tx`insert into execution_path_uses (id, owner_user_id, run_id, kind, machine_name, machine_instance_id, canonical_path) values (${use}, ${owner}, ${run}, 'run_root', 'fixture', ${crypto.randomUUID()}, '/private/recovery-fixture')`;
      await tx`insert into repositories (id, owner_user_id, display_name) values (${repository}, ${owner}, 'Recovery fixture')`;
      await tx`insert into checkouts (id, owner_user_id, repository_id, executor_id, path, kind, origin) values (${main}, ${owner}, ${repository}, 'fixture', '/main', 'main', 'registered')`;
      await tx`insert into checkouts (id, owner_user_id, repository_id, executor_id, path, kind, origin, parent_checkout_id) values (${checkout}, ${owner}, ${repository}, 'fixture', '/linked', 'worktree', 'registered', ${main})`;
      await tx`insert into checkout_removal_operations (id, owner_user_id, checkout_id, machine_name, machine_instance_id, canonical_path, force) values (${removal}, ${owner}, ${checkout}, 'fixture', ${crypto.randomUUID()}, '/linked', false)`;
    });
  });

  afterAll(async () => {
    await asOwner(
      (tx) => tx`delete from checkout_removal_operations where id = ${removal}`,
    );
    await asOwner(
      (tx) => tx`delete from execution_path_uses where id = ${use}`,
    );
    await client`delete from users where id = ${owner}`;
    await client.end();
  });

  it('provisions an exact-ID operator lookup', async () => {
    const [result] =
      await client`select to_regprocedure('public.llame_execution_path_owner(text,uuid)') is not null as available`;

    expect(result?.available).toBe(true);
  });

  it('returns no identity to normal or tenant-marked transactions', async () => {
    expect(
      await client`select public.llame_execution_path_owner('use', ${use}) as owner`,
    ).toEqual([{ owner: null }]);

    const result = await asOwner(async (tx) => {
      await tx`select set_config('app.repositories_operator', 'true', true)`;

      return tx`select public.llame_execution_path_owner('use', ${use}) as owner`;
    });

    expect(result).toEqual([{ owner: null }]);
  });

  it('returns only the requested owner under the trusted operator marker', async () => {
    const result = await client.begin(async (tx) => {
      await tx`select set_config('app.repositories_operator', 'true', true)`;

      return {
        found:
          await tx`select public.llame_execution_path_owner('use', ${use}) as owner`,
        removal:
          await tx`select public.llame_execution_path_owner('removal', ${removal}) as owner`,
        missing:
          await tx`select public.llame_execution_path_owner('use', ${crypto.randomUUID()}) as owner`,
        invalid:
          await tx`select public.llame_execution_path_owner('invalid', ${use}) as owner`,
      };
    });

    expect(result).toEqual({
      found: [{ owner }],
      removal: [{ owner }],
      missing: [{ owner: null }],
      invalid: [{ owner: null }],
    });
    expect(
      await client`select public.llame_execution_path_owner('use', ${use}) as owner`,
    ).toEqual([{ owner: null }]);
  });
  it('does not grant the operator lookup to unrelated database roles', async () => {
    const url = process.env.TEST_UNPRIVILEGED_DATABASE_URL;

    if (!url)
      throw new Error(
        'Recovery privilege tests require TEST_UNPRIVILEGED_DATABASE_URL',
      );
    const unprivileged = postgres(url, { max: 1 });

    try {
      await expect(
        unprivileged`select public.llame_execution_path_owner('use', ${use})`,
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await unprivileged.end();
    }
  });

  it('scopes the operator repository marker to one exact-ID transaction', async () => {
    const repository = new OperatorRecoveryRepository(drizzle({ client }));
    await expect(repository.findOwner('use', use)).resolves.toBe(owner);
    await expect(repository.findOwner('removal', removal)).resolves.toBe(owner);
    await expect(
      repository.findOwner('use', crypto.randomUUID()),
    ).resolves.toBeUndefined();
    expect(
      await client`select public.llame_execution_path_owner('use', ${use}) as owner`,
    ).toEqual([{ owner: null }]);
  });
});
