/**
 * Chat deletion on a live DB (RLS + FK cascade):
 * - owner delete removes the chat AND cascades its messages;
 * - a cross-tenant delete is a no-op (RLS) — the chat survives;
 * - ChatsService.deleteChat cancels an in-flight run BEFORE deleting (so the
 *   provider stream stops instead of billing until the deadman timeout).
 *
 * TEST_DATABASE_URL-gated; run by test:integration.
 */

/* eslint-disable @typescript-eslint/no-unsafe-assignment */

import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { type Sql } from 'postgres';
import { noopEmbedDispatch } from '../search/search-embed-dispatch.stub';
import { noopQueryEmbedder } from '../search/chat-search-query-embedder.stub';
import { noopReindexDispatch } from '../search/search-reindex-dispatch.stub';

import * as schema from '../db/schema';
import { TenantDbService, type Db } from '../db/tenant-db.service';
import { ChatsRepository, MessagesRepository } from './chats-repository';
import { ChatsService } from './chats.service';
import { RUN_CONTROL_CHANNEL } from '../runs/run-control';
import { RunsRepository } from '../runs/runs-repository';

const TEST_DB_URL = process.env['TEST_DATABASE_URL'];
const describeIfDb = TEST_DB_URL ? describe : describe.skip;

type SqlClient = Sql;

describeIfDb('chat deletion — RLS + cascade + run cancel', () => {
  let sql: SqlClient;
  let db: Db;
  let tenantDb: TenantDbService;
  let a: string;
  let b: string;

  const newChat = async (owner: string): Promise<string> => {
    const id = crypto.randomUUID();
    await tenantDb.runAs(owner, (tx) =>
      new ChatsRepository(tx).createIfAbsent({ id, ownerUserId: owner }),
    );

    return id;
  };

  beforeAll(async () => {
    const postgres = await import('postgres');
    const connect = postgres.default ?? postgres;
    const ssl = /sslmode=require/.test(TEST_DB_URL!) ? 'require' : false;
    sql = connect(TEST_DB_URL!, { ssl, max: 5 });
    db = drizzle({ client: sql });
    tenantDb = new TenantDbService(db);
    a = crypto.randomUUID();
    b = crypto.randomUUID();

    for (const id of [a, b]) {
      await sql`INSERT INTO users (id, name, email) VALUES (${id}, 'D', ${`d-${id}@t.com`})`;
    }
  });

  afterAll(async () => {
    if (sql) {
      await sql`DELETE FROM users WHERE id IN (${a}, ${b})`;
      await sql.end();
    }
  });

  it('owner delete removes the chat and cascades its messages', async () => {
    const chat = await newChat(a);
    await tenantDb.runAs(a, async (tx) => {
      await new MessagesRepository(tx).create({
        chatId: chat,
        role: 'user',
        senderUserId: a,
        parts: [{ type: 'text', text: 'hi' }],
      });
    });

    const deleted = await tenantDb.runAs(a, (tx) =>
      new ChatsRepository(tx).deleteById(chat, a),
    );

    expect(deleted).toBe(true);

    // Chat gone, and the cascade cleaned the children (raw counts, no RLS).
    const [{ n: chatN }] =
      await sql`SELECT count(*)::int AS n FROM chats WHERE id = ${chat}`;

    const [{ n: msgN }] =
      await sql`SELECT count(*)::int AS n FROM messages WHERE chat_id = ${chat}`;

    expect({ chatN, msgN }).toEqual({ chatN: 0, msgN: 0 });
  });

  it('a cross-tenant delete is a no-op — the chat survives', async () => {
    const chat = await newChat(a);

    const deleted = await tenantDb.runAs(b, (tx) =>
      new ChatsRepository(tx).deleteById(chat, b),
    );

    expect(deleted).toBe(false);

    const survivor = await tenantDb.runAs(a, (tx) =>
      new ChatsRepository(tx).findById(chat, a),
    );

    expect(survivor?.id).toBe(chat);
  });

  it.each(['running_model', 'awaiting_jobs'] as const)(
    'deleteChat cancels and removes a %s Run without queue wake',
    async (status) => {
      const chat = await newChat(a);
      const runId = crypto.randomUUID();
      // Seed an active Run as the owner (RLS admits it inside runAs).
      await tenantDb.runAs(a, (tx) =>
        tx.insert(schema.runs).values({
          id: runId,
          chatId: chat,
          userId: a,
          selector: 'system:openai:gpt-5.4-mini',
          modelId: 'system:openai:gpt-5.4-mini',
          status,
        }),
      );

      const control: Array<string> = [];

      const listener = await sql.listen(RUN_CONTROL_CHANNEL, (raw) =>
        control.push(raw),
      );

      const service = new ChatsService(
        tenantDb,
        noopReindexDispatch(),
        noopEmbedDispatch(),
        noopQueryEmbedder(),
      );

      try {
        await expect(service.deleteChat(a, chat)).rejects.toThrow(
          'The Chat has a Run that has not stopped.',
        );
        await vi.waitFor(() => expect(control).toHaveLength(1));

        const requested = await tenantDb.runAs(a, (tx) =>
          new RunsRepository(tx).findById(runId, a),
        );

        if (requested === undefined) throw new Error('Run disappeared');

        expect(requested.status).toBe(status);
        expect(requested.cancelRequestedAt).not.toBeNull();

        await tenantDb.runAs(a, (tx) =>
          tx
            .update(schema.runs)
            .set({ status: 'cancelled', finishedAt: new Date() })
            .where(eq(schema.runs.id, runId)),
        );

        await expect(service.deleteChat(a, chat)).resolves.toBe(true);
      } finally {
        await listener.unlisten();
      }

      // The cancellation was sent on the run-control channel, delivered on
      // commit. The first delete remains fenced until that executor/worker
      // confirmation is durable.
      expect(JSON.parse(control[0])).toEqual({ runId, kind: 'cancel' });

      const [{ n }] =
        await sql`SELECT count(*)::int AS n FROM runs WHERE id = ${runId}`;

      expect(n).toBe(0);
    },
  );
});
