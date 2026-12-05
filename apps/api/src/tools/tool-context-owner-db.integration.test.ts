import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { type Sql } from 'postgres';
import {
  TenantDbService,
  bindOwnerRunner,
  type Db,
} from '../db/tenant-db.service';
import { type ToolContext } from './types';

const TEST_DB_URL = process.env['TEST_DATABASE_URL'];

if (!TEST_DB_URL) {
  throw new Error(
    'TEST_DATABASE_URL is required for tool-context owner isolation tests',
  );
}

/**
 * A tool reaches the database only through `ToolContext.ownerDb`. Whatever a
 * tool runs there, including statements that name another Owner's rows, sees
 * and changes only the context owner's rows.
 */
describe('ToolContext.ownerDb owner isolation', () => {
  let client: Sql;
  let db: Db;
  let tenantDb: TenantDbService;
  let owner: string;
  let foreign: string;
  let foreignChatId: string;

  const contextOf = (userId: string): ToolContext => ({
    userId,
    chatId: crypto.randomUUID(),
    ownerDb: bindOwnerRunner(tenantDb, userId),
    configuredCredentials: [],
  });

  beforeAll(async () => {
    const postgres = await import('postgres');
    const connect = postgres.default ?? postgres;
    client = connect(TEST_DB_URL, {
      ssl: /sslmode=require/.test(TEST_DB_URL) ? 'require' : false,
      max: 3,
    });
    db = drizzle({ client });
    tenantDb = new TenantDbService(db);
    owner = crypto.randomUUID();
    foreign = crypto.randomUUID();

    for (const id of [owner, foreign])
      await client`INSERT INTO users (id, name, email) VALUES (${id}, 'tool', ${`${id}@tool.test`})`;
    foreignChatId = crypto.randomUUID();

    await tenantDb.runAs(foreign, (tx) =>
      tx.execute(
        sql`INSERT INTO chats (id, owner_user_id, title) VALUES (${foreignChatId}::uuid, ${foreign}, 'private')`,
      ),
    );
  });

  afterAll(async () => {
    if (client) {
      for (const id of [owner, foreign])
        await client`DELETE FROM users WHERE id = ${id}`;
      await client.end();
    }
  });

  it("does not show another Owner's rows to a tool, even when it names them", async () => {
    const visible = await contextOf(owner).ownerDb.run((tx) =>
      tx.execute(sql`SELECT id FROM chats WHERE id = ${foreignChatId}::uuid`),
    );

    expect(visible).toHaveLength(0);

    const own = await contextOf(foreign).ownerDb.run((tx) =>
      tx.execute(sql`SELECT id FROM chats WHERE id = ${foreignChatId}::uuid`),
    );

    expect(own).toHaveLength(1);
  });

  it("does not let a tool change or create another Owner's rows", async () => {
    const updated = await contextOf(owner).ownerDb.run((tx) =>
      tx.execute(
        sql`UPDATE chats SET title = 'taken' WHERE id = ${foreignChatId}::uuid RETURNING id`,
      ),
    );

    expect(updated).toHaveLength(0);

    await expect(
      contextOf(owner).ownerDb.run((tx) =>
        tx.execute(
          sql`INSERT INTO chats (id, owner_user_id, title) VALUES (${crypto.randomUUID()}::uuid, ${foreign}, 'planted')`,
        ),
      ),
    ).rejects.toThrow(/row-level security|Failed query/);

    const [row] = await contextOf(foreign).ownerDb.run((tx) =>
      tx.execute(
        sql`SELECT title FROM chats WHERE id = ${foreignChatId}::uuid`,
      ),
    );

    expect(row?.['title']).toBe('private');
  });
});
