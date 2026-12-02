/**
 * The project-rename data migration on a live DB (forced RLS): run as the
 * identity-less owner, it rewrites a stored pre-rename recency-digest envelope
 * so compaction can read the baseline again, and a rerun changes nothing.
 *
 * TEST_DATABASE_URL-gated; run by test:integration.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { type Sql } from 'postgres';

import { MessagesRepository, ChatsRepository } from '../chats/chats-repository';
import {
  createRecencyDigestItem,
  deriveRecencyDigestState,
  recencyDigestBaselineBody,
} from '../chats/recency-digest-item';
import { TenantDbService, type Db } from './tenant-db.service';

const TEST_DB_URL = process.env['TEST_DATABASE_URL'];
const describeIfDb = TEST_DB_URL ? describe : describe.skip;

const OLD_LINE = 'Inserted by llame; not written by the user.';
const NEW_LINE = 'Inserted by Stead; not written by the user.';

describeIfDb('rename_context_provenance migration', () => {
  let sql: Sql;
  let tenantDb: TenantDbService;
  let migration: string;

  beforeAll(async () => {
    const postgres = await import('postgres');
    const connect = postgres.default ?? postgres;
    const ssl = /sslmode=require/.test(TEST_DB_URL!) ? 'require' : false;
    sql = connect(TEST_DB_URL!, { ssl, max: 2 });
    const db: Db = drizzle({ client: sql });
    tenantDb = new TenantDbService(db);
    migration = await readFile(
      path.resolve(
        process.cwd(),
        'src/db/migrations/20261202212427_rename_context_provenance/migration.sql',
      ),
      'utf8',
    );
  });

  afterAll(async () => {
    await sql?.end();
  });

  async function seedPreRenameBaseline(): Promise<{
    owner: string;
    chatId: string;
  }> {
    const owner = crypto.randomUUID();
    await sql`INSERT INTO users (id, name, email) VALUES (${owner}, 'P', ${`p-${owner}@t.com`})`;
    const chatId = crypto.randomUUID();

    const item = createRecencyDigestItem({
      runId: crypto.randomUUID(),
      payload: {
        version: 1,
        kind: 'baseline',
        announced: [],
        association: { kind: 'origin', chatId },
      },
      body: 'stored digest body',
    });

    const stored = {
      ...item,
      data: { ...item.data, text: item.data.text.replace(NEW_LINE, OLD_LINE) },
    };

    await tenantDb.runAs(owner, async (tx) => {
      await new ChatsRepository(tx).createIfAbsent({
        id: chatId,
        ownerUserId: owner,
        title: 'pre-rename',
      });
      await new MessagesRepository(tx).create({
        chatId,
        role: 'user',
        senderUserId: null,
        parts: [stored],
      });
    });

    return { owner, chatId };
  }

  async function storedBaselineBody(
    owner: string,
    chatId: string,
  ): Promise<string> {
    const parts = await tenantDb.runAs(owner, async (tx) =>
      (await new MessagesRepository(tx).findByChatId(chatId, owner)).flatMap(
        (message) => message.parts,
      ),
    );

    const { baseline } = deriveRecencyDigestState(parts);

    if (baseline === undefined) throw new Error('baseline not stored');

    return recencyDigestBaselineBody(baseline);
  }

  async function runMigration(): Promise<void> {
    await sql.begin((tx) => tx.unsafe(migration));
  }

  it('rewrites a stored pre-rename envelope under forced RLS so its baseline parses', async () => {
    const { owner, chatId } = await seedPreRenameBaseline();

    await expect(storedBaselineBody(owner, chatId)).rejects.toThrow(
      'Invalid recency digest baseline envelope',
    );

    await runMigration();

    await expect(storedBaselineBody(owner, chatId)).resolves.toBe(
      'stored digest body',
    );
  });

  it('changes nothing on a rerun', async () => {
    const { owner, chatId } = await seedPreRenameBaseline();
    await runMigration();

    const stored = (): Promise<string> =>
      tenantDb.runAs(owner, async (tx) =>
        JSON.stringify(
          (await new MessagesRepository(tx).findByChatId(chatId, owner)).map(
            (message) => message.parts,
          ),
        ),
      );

    const once = await stored();

    await runMigration();

    expect(once).toContain(NEW_LINE);
    expect(await stored()).toBe(once);
  });
});
