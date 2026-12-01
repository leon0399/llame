import postgres, { type Sql, type TransactionSql } from 'postgres';

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
  throw new Error('Execution-path integration tests require TEST_DATABASE_URL');
}

describe('execution-path persistence', () => {
  let client: Sql;
  const machineId = crypto.randomUUID();
  const owners = [crypto.randomUUID(), crypto.randomUUID()];

  const fixtures = owners.map((owner) => ({
    owner,
    chat: crypto.randomUUID(),
    run: crypto.randomUUID(),
    repository: crypto.randomUUID(),
    main: crypto.randomUUID(),
    checkout: crypto.randomUUID(),
    use: crypto.randomUUID(),
    removal: crypto.randomUUID(),
  }));

  const asOwner = <T>(
    owner: string,
    work: (tx: TransactionSql) => Promise<T>,
  ) =>
    client.begin(async (tx) => {
      await tx`select set_config('app.current_user_id', ${owner}, true)`;

      return work(tx);
    });

  beforeAll(async () => {
    client = postgres(databaseUrl, { max: 2 });

    for (const fixture of fixtures) {
      await client`insert into users (id, name) values (${fixture.owner}, 'Path fixture')`;
      await asOwner(fixture.owner, async (tx) => {
        await tx`insert into chats (id, owner_user_id) values (${fixture.chat}, ${fixture.owner})`;
        await tx`insert into runs (id, chat_id, user_id, model_id, selector, status)
          values (${fixture.run}, ${fixture.chat}, ${fixture.owner}, 'fixture', 'fixture', 'completed')`;
        await tx`insert into repositories (id, owner_user_id, display_name)
          values (${fixture.repository}, ${fixture.owner}, 'fixture')`;
        await tx`insert into checkouts (id, owner_user_id, repository_id, executor_id, path, kind, origin)
          values (${fixture.main}, ${fixture.owner}, ${fixture.repository}, 'machine:fixture', '/main', 'main', 'registered')`;
        await tx`insert into checkouts (id, owner_user_id, repository_id, executor_id, path, kind, origin, parent_checkout_id)
          values (${fixture.checkout}, ${fixture.owner}, ${fixture.repository}, 'machine:fixture', '/worktree', 'worktree', 'registered', ${fixture.main})`;
        await tx`insert into execution_path_uses (id, owner_user_id, run_id, kind, machine_name, machine_instance_id, canonical_path)
          values (${fixture.use}, ${fixture.owner}, ${fixture.run}, 'run_root', 'fixture', ${machineId}, '/workspace')`;
        await tx`insert into checkout_removal_operations (id, owner_user_id, checkout_id, machine_name, machine_instance_id, canonical_path, force)
          values (${fixture.removal}, ${fixture.owner}, ${fixture.checkout}, 'fixture', ${machineId}, '/worktree', false)`;
      });
    }
  });

  afterAll(async () => {
    for (const fixture of fixtures) {
      await asOwner(fixture.owner, async (tx) => {
        await tx`delete from checkout_removal_operations where owner_user_id = ${fixture.owner}`;
        await tx`delete from execution_path_uses where owner_user_id = ${fixture.owner}`;
      });
      await client`delete from users where id = ${fixture.owner}`;
    }

    await client.end();
  });

  it('enables and forces owner isolation on both protection tables', async () => {
    const tables = await client`
      select relname, relrowsecurity, relforcerowsecurity
      from pg_class
      where relnamespace = 'public'::regnamespace
        and relname in ('execution_path_uses', 'checkout_removal_operations')
      order by relname
    `;

    expect(tables).toEqual([
      {
        relname: 'checkout_removal_operations',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
      {
        relname: 'execution_path_uses',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ]);
  });

  it('hides foreign records and records read without tenant identity', async () => {
    for (const fixture of fixtures) {
      const visible = await asOwner(fixture.owner, async (tx) => ({
        uses: await tx`select id from execution_path_uses`,
        removals: await tx`select id from checkout_removal_operations`,
      }));

      expect(visible.uses).toEqual([{ id: fixture.use }]);
      expect(visible.removals).toEqual([{ id: fixture.removal }]);
    }

    expect(await client`select id from execution_path_uses`).toEqual([]);
    expect(await client`select id from checkout_removal_operations`).toEqual(
      [],
    );
  });

  it('refuses writes under another owner identity', async () => {
    const [owner, other] = fixtures;

    if (!owner || !other) throw new Error('Expected two owner fixtures');

    await expect(
      asOwner(
        other.owner,
        (tx) => tx`
      insert into execution_path_uses (id, owner_user_id, run_id, kind, machine_name, machine_instance_id, canonical_path)
      values (${crypto.randomUUID()}, ${owner.owner}, ${owner.run}, 'run_root', 'fixture', ${machineId}, '/foreign')
    `,
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asOwner(
        other.owner,
        (tx) => tx`
      insert into checkout_removal_operations (id, owner_user_id, checkout_id, machine_name, machine_instance_id, canonical_path, force)
      values (${crypto.randomUUID()}, ${owner.owner}, ${owner.main}, 'fixture', ${machineId}, '/foreign', true)
    `,
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('refuses references to another owners Run or checkout', async () => {
    const [owner, other] = fixtures;

    if (!owner || !other) throw new Error('Expected two owner fixtures');

    await expect(
      asOwner(
        other.owner,
        (tx) => tx`
      insert into execution_path_uses (id, owner_user_id, run_id, kind, tool_call_id, machine_name, machine_instance_id, canonical_path)
      values (${crypto.randomUUID()}, ${other.owner}, ${owner.run}, 'native_attempt', 'fixture-call', 'fixture', ${machineId}, '/foreign')
    `,
      ),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      asOwner(
        other.owner,
        (tx) => tx`
      insert into checkout_removal_operations (id, owner_user_id, checkout_id, machine_name, machine_instance_id, canonical_path, force)
      values (${crypto.randomUUID()}, ${other.owner}, ${owner.main}, 'fixture', ${machineId}, '/foreign', true)
    `,
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('keeps protection when parent records are deleted', async () => {
    for (const fixture of fixtures) {
      await expect(
        asOwner(
          fixture.owner,
          (tx) => tx`
        delete from chats where id = ${fixture.chat}
      `,
        ),
      ).rejects.toMatchObject({ code: '23503' });
      await expect(
        asOwner(
          fixture.owner,
          (tx) => tx`
        delete from checkouts where id = ${fixture.checkout}
      `,
        ),
      ).rejects.toMatchObject({ code: '23503' });

      const protectedRows = await asOwner(fixture.owner, async (tx) => ({
        uses: await tx`select id from execution_path_uses where id = ${fixture.use}`,
        removals:
          await tx`select id from checkout_removal_operations where id = ${fixture.removal}`,
      }));

      expect(protectedRows.uses).toEqual([{ id: fixture.use }]);
      expect(protectedRows.removals).toEqual([{ id: fixture.removal }]);
    }
  });

  it('pins the cross-owner function to a boolean-only privileged boundary', async () => {
    const functions = await client`
      select p.prosecdef, r.rolname, p.proconfig,
        pg_get_function_result(p.oid) as result_type
      from pg_proc p join pg_roles r on r.oid = p.proowner
      where p.oid = 'llame_execution_path_conflict(text,uuid)'::regprocedure
    `;

    expect(functions).toEqual([
      {
        prosecdef: true,
        rolname: 'app_rls',
        proconfig: ['search_path=pg_catalog, public'],
        result_type: 'boolean',
      },
    ]);
  });

  it('fails closed without identity or for a foreign target', async () => {
    const [owner, other] = fixtures;

    if (!owner || !other) throw new Error('Expected two owner fixtures');

    expect(
      await client`
      select llame_execution_path_conflict('removal', ${owner.removal}::uuid) as conflict
    `,
    ).toEqual([{ conflict: true }]);
    expect(
      await asOwner(
        other.owner,
        (tx) => tx`
      select llame_execution_path_conflict('removal', ${owner.removal}::uuid) as conflict
    `,
      ),
    ).toEqual([{ conflict: true }]);
    expect(
      await asOwner(
        owner.owner,
        (tx) => tx`
      select llame_execution_path_conflict('invalid', ${owner.removal}::uuid) as conflict
    `,
      ),
    ).toEqual([{ conflict: true }]);
  });

  it.each([
    { target: '/app', use: '/app', conflict: true },
    { target: '/app', use: '/app/child', conflict: true },
    { target: '/app/child', use: '/app', conflict: true },
    { target: '/', use: '/app', conflict: true },
    { target: '/app', use: '/application', conflict: false },
    { target: '/app', use: '/other', conflict: false },
  ])('checks cross-owner overlap for $target and $use', async (entry) => {
    const [owner, other] = fixtures;

    if (!owner || !other) throw new Error('Expected two owner fixtures');

    try {
      await asOwner(
        owner.owner,
        (tx) => tx`
        update checkout_removal_operations set canonical_path = ${entry.target}
        where id = ${owner.removal}
      `,
      );
      await asOwner(
        other.owner,
        (tx) => tx`
        update execution_path_uses set canonical_path = ${entry.use}
        where id = ${other.use}
      `,
      );

      const result = await asOwner(
        owner.owner,
        (tx) => tx`
        select llame_execution_path_conflict('removal', ${owner.removal}::uuid) as conflict
      `,
      );

      expect(result).toEqual([{ conflict: entry.conflict }]);
    } finally {
      await asOwner(
        owner.owner,
        (tx) => tx`
        update checkout_removal_operations set canonical_path = '/worktree'
        where id = ${owner.removal}
      `,
      );
      await asOwner(
        other.owner,
        (tx) => tx`
        update execution_path_uses set canonical_path = '/workspace'
        where id = ${other.use}
      `,
      );
    }
  });

  it('withholds public execution permission', async () => {
    const url = process.env.TEST_UNPRIVILEGED_DATABASE_URL;

    if (!url) throw new Error('Expected the unprivileged fixture role');

    const unprivileged = postgres(url, { max: 1 });

    try {
      await expect(unprivileged`
        select llame_execution_path_conflict('removal', ${crypto.randomUUID()}::uuid)
      `).rejects.toMatchObject({ code: '42501' });
    } finally {
      await unprivileged.end();
    }
  });

  it('refuses stale or incomplete evidence when sealing an operation', async () => {
    const [owner, other] = fixtures;
    const epoch = crypto.randomUUID();

    if (!owner || !other) throw new Error('Expected two owner fixtures');

    try {
      for (const fixture of fixtures) {
        await asOwner(fixture.owner, async (tx) => {
          await tx`update execution_path_uses
            set daemon_epoch = ${epoch}, evidence_id = ${crypto.randomUUID()}
            where id = ${fixture.use}`;
          await tx`update checkout_removal_operations
            set daemon_epoch = ${epoch}, evidence_id = ${crypto.randomUUID()},
              canonical_path = ${`/removals/${fixture.owner}`}
            where id = ${fixture.removal}`;
        });
      }

      expect(
        await asOwner(
          owner.owner,
          (tx) => tx`
        select llame_execution_path_conflict('removal', ${owner.removal}::uuid) as conflict
      `,
        ),
      ).toEqual([{ conflict: false }]);

      await asOwner(
        other.owner,
        (tx) => tx`
        update execution_path_uses set daemon_epoch = ${crypto.randomUUID()}
        where id = ${other.use}
      `,
      );
      expect(
        await asOwner(
          owner.owner,
          (tx) => tx`
        select llame_execution_path_conflict('removal', ${owner.removal}::uuid) as conflict
      `,
        ),
      ).toEqual([{ conflict: true }]);

      await asOwner(
        other.owner,
        (tx) => tx`
        update execution_path_uses set daemon_epoch = null, evidence_id = null
        where id = ${other.use}
      `,
      );
      expect(
        await asOwner(
          owner.owner,
          (tx) => tx`
        select llame_execution_path_conflict('removal', ${owner.removal}::uuid) as conflict
      `,
        ),
      ).toEqual([{ conflict: true }]);
    } finally {
      for (const fixture of fixtures) {
        await asOwner(fixture.owner, async (tx) => {
          await tx`update execution_path_uses set daemon_epoch = null, evidence_id = null
            where id = ${fixture.use}`;
          await tx`update checkout_removal_operations
            set daemon_epoch = null, evidence_id = null, canonical_path = '/worktree'
            where id = ${fixture.removal}`;
        });
      }
    }
  });

  it('prevents use admission into another owners protected removal', async () => {
    const [owner] = fixtures;

    if (!owner) throw new Error('Expected an owner fixture');

    await asOwner(owner.owner, async (tx) => {
      await tx`update checkout_removal_operations set canonical_path = '/elsewhere'
        where id = ${owner.removal}`;
      await tx`update execution_path_uses set canonical_path = '/worktree/child'
        where id = ${owner.use}`;

      const result = await tx`
        select llame_execution_path_conflict('use', ${owner.use}::uuid) as conflict
      `;

      expect(result).toEqual([{ conflict: true }]);
      await tx`update execution_path_uses set canonical_path = '/workspace'
        where id = ${owner.use}`;
      await tx`update checkout_removal_operations set canonical_path = '/worktree'
        where id = ${owner.removal}`;
    });
  });
});
