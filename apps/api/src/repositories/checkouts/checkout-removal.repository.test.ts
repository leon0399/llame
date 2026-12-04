import { drizzle } from 'drizzle-orm/postgres-js';

import { type Checkout } from '../../db/schema';
import { CheckoutRemovalRepository } from './checkout-removal.repository';

const checkout: Checkout = {
  id: 'checkout',
  ownerUserId: 'owner',
  repositoryId: 'repository',
  executorId: 'host',
  path: 'machine://host/worktree',
  kind: 'worktree',
  parentCheckoutId: 'main',
  branch: 'feature',
  origin: 'created',
  worktreeBase: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

function databaseWithQueryLog() {
  const queries: Array<{ sql: string; params: Array<unknown> }> = [];

  const db = drizzle.mock({
    logger: {
      logQuery(sql, params) {
        queries.push({ sql, params });
      },
    },
  });

  return { db, queries };
}

function queryResult(rows: Array<{ id: string }>): never {
  const terminal = Promise.resolve(rows);
  const chain = () => terminal;

  // SAFETY: this test double supplies the fluent methods and real Promise this repository uses.
  // eslint-disable-next-line typescript/no-unsafe-type-assertion
  return Object.assign(terminal, {
    from: chain,
    where: chain,
    limit: chain,
  }) as never;
}

afterEach(() => vi.restoreAllMocks());

it('selects lease Chat ids and both Workspace overlap directions under the owner fence', async () => {
  const { db, queries } = databaseWithQueryLog();
  await new CheckoutRemovalRepository(db)
    .lockCheckoutChats('owner', checkout)
    .catch(() => undefined);
  expect(queries).toHaveLength(1);
  const query = queries[0];

  if (query === undefined)
    throw new Error('The Chat fence query was not built.');
  expect(query.sql).toContain('select "chat_id" from "worktree_leases"');
  expect(query.sql).toContain('starts_with("chats"."workspace_root",');
  expect(query.sql).toContain('rtrim("chats"."workspace_root",');
  // The owner fence and the Chat ids it locks, so swapped columns fail.
  expect(query.sql).toContain('"chats"."owner_user_id" =');
  expect(query.sql).toContain('"chats"."id" in');
  expect(query.sql).toContain('for update');
  expect(query.params).toEqual([
    'owner',
    checkout.path,
    checkout.path + '/',
    checkout.path,
    'owner',
    checkout.id,
  ]);
});

it('restricts active jobs to the supplied Chat ids and running state', async () => {
  const { db, queries } = databaseWithQueryLog();
  await new CheckoutRemovalRepository(db)
    .hasActiveCheckoutWork('owner', ['chat-a', 'chat-b'])
    .catch(() => undefined);
  expect(queries).toHaveLength(2);
  const jobs = queries.find((query) => query.sql.includes('from "chat_jobs"'));
  expect(jobs?.sql).toContain('"chat_jobs"."owner_user_id" =');
  expect(jobs?.sql).toContain('"chat_jobs"."state" =');
  expect(jobs?.sql).toContain('"chat_jobs"."chat_id" in');
  expect(jobs?.params).toEqual(['owner', 'chat-a', 'chat-b', 'running', 1]);
});

it('returns no active use without touching storage for an empty Chat set', async () => {
  const { db, queries } = databaseWithQueryLog();
  await expect(
    new CheckoutRemovalRepository(db).hasActiveCheckoutWork('owner', []),
  ).resolves.toBe(false);
  expect(queries).toEqual([]);
});

it.each([
  { runs: [], jobs: [], active: false },
  { runs: [{ id: 'run' }], jobs: [], active: true },
  { runs: [], jobs: [{ id: 'job' }], active: true },
])(
  'reports active use from Runs and jobs: $active',
  async ({ runs, jobs, active }) => {
    const db = drizzle.mock();
    vi.spyOn(db, 'select')
      .mockImplementationOnce(() => queryResult(runs))
      .mockImplementationOnce(() => queryResult(jobs));
    await expect(
      new CheckoutRemovalRepository(db).hasActiveCheckoutWork('owner', [
        'chat',
      ]),
    ).resolves.toBe(active);
  },
);
