/**
 * RLS integration tests — requires a real PostgreSQL connection.
 *
 * Set TEST_DATABASE_URL to a connection string to run. The connecting role MUST be:
 *   - NOT a superuser and NOT BYPASSRLS (those bypass RLS unconditionally), and
 *   - ideally the OWNER of the chats/messages tables — that is the worst case for a
 *     self-hosted deployment (one Postgres role owns, migrates, AND serves the app).
 *     RLS only constrains a table owner when FORCE ROW LEVEL SECURITY is set, so a
 *     green run as the owner proves FORCE is doing its job.
 *
 * Example (the test:integration globalSetup provisions exactly this — it picks a free port
 * in 55440–55490 per invocation, or honors RLS_TEST_PORT, and prints it):
 *   TEST_DATABASE_URL="postgres://app:app@localhost:<port>/stead_test" pnpm --filter api test
 *
 * If TEST_DATABASE_URL is not set, all tests in this file are skipped.
 *
 * Acceptance criteria covered (#53):
 * - RLS ENABLED *and* FORCED on chats, messages, runs, run_events, and chat_deliveries
 * - the connecting role is non-superuser (otherwise the test would be meaningless)
 * - SET LOCAL app.current_user_id correctly scopes reads
 * - cross-tenant read returns zero rows (chats and messages)
 * - messages.parts round-trips AI SDK v5 UIMessage parts (write→read equality)
 * - ChatsService.runAs engages RLS at the app layer (service-level isolation test)
 *
 * NOTE: this file uses `any` for the postgres.js client, loaded dynamically so the
 * module does not connect at import time when TEST_DATABASE_URL is absent.
 */

/* eslint-disable @typescript-eslint/no-unsafe-assignment */

import { sql as dsql } from 'drizzle-orm';
import { noopEmbedDispatch } from '../testing/search-embed-dispatch.stub';
import { noopQueryEmbedder } from '../testing/chat-search-query-embedder.stub';
import { noopReindexDispatch } from '../testing/search-reindex-dispatch.stub';
import { drizzle } from 'drizzle-orm/postgres-js';
import { type Sql, type TransactionSql } from 'postgres';

import {
  ChatsRepository,
  MessagesRepository,
  type Db,
} from './chats-repository';
import { TenantDbService } from '../db/tenant-db.service';
import { RunEventsRepository } from '../runs/runs-repository';
import { PromptImportPartsRepository } from './prompt-import-parts.repository';
import { SessionsRepository } from '../auth/sessions/sessions.repository';
import { isRecord } from '@workspace/runtime-safety';
import { ChatsService } from './management/chats.service';
import { createCompactionCheckpointPart } from './context-item-producers';

const TEST_DB_URL = process.env['TEST_DATABASE_URL'];
const describeIfDb = TEST_DB_URL ? describe : describe.skip;

type SqlClient = Sql;

/** The raw wire shape of a checkpoint row's parts, pinned by the raw-SQL tests below. */
const checkpointParts = [
  {
    type: 'data-context',
    data: {
      v: 1,
      producer: 'compaction',
      form: 'checkpoint',
      runId: '00000000-0000-4000-8000-000000000000',
      payload: { v: 1, summary: 'private summary' },
      text: '<system-reminder>private checkpoint</system-reminder>',
    },
  },
];

/** Asserts a raw `sql` template-tag row carries a string `id`. */
function assertRowId(r: unknown): asserts r is { id: string } {
  if (!isRecord(r) || typeof r.id !== 'string') {
    throw new Error('Expected a session row with a string id');
  }
}

describeIfDb('RLS integration — cross-tenant isolation under FORCE', () => {
  let sql: SqlClient;
  let db: Db;
  let userAId: string;
  let userBId: string;

  /**
   * Run `fn` inside a transaction scoped to `userId` via app.current_user_id.
   * Uses set_config(..., is_local = true) — the parameterizable equivalent of
   * `SET LOCAL` (plain `SET LOCAL x = $1` cannot take a bind parameter). This
   * mirrors what the request layer must do for every chats/messages query.
   */
  const asUser = <T>(userId: string, fn: (tx: TransactionSql) => Promise<T>) =>
    sql.begin(async (tx) => {
      await tx`SELECT set_config('app.current_user_id', ${userId}, true)`;

      return fn(tx);
    });

  const runAsPublic = <T>(fn: (tx: TransactionSql) => Promise<T>) =>
    sql.begin(async (tx) => {
      await tx`SELECT set_config('app.current_user_id', '', true)`;

      return fn(tx);
    });

  beforeAll(async () => {
    // Dynamic import to avoid connecting at module load time.
    const postgres = await import('postgres');
    const connect = postgres.default ?? postgres;
    // Local test databases (docker) have no TLS; only require it if the URL asks.
    const ssl = /sslmode=require/.test(TEST_DB_URL!) ? 'require' : false;
    // max: 2 (not 1) so beforeAll/afterAll raw-sql cleanup never deadlocks against a
    // still-open runAs transaction — with a single pooled connection, a tx left open
    // by a failing test would block afterAll's DELETE and hang the process in CI.
    sql = connect(TEST_DB_URL!, { ssl, max: 2 });
    // Drizzle client over the same pool — used to round-trip through the actual
    // production repository code path (not hand-rolled SQL).
    db = drizzle({ client: sql });

    // users has no RLS, so the owner can seed it directly (no scope needed).
    userAId = crypto.randomUUID();
    userBId = crypto.randomUUID();
    await sql`INSERT INTO users (id, name, email) VALUES (${userAId}, 'User A', ${`test-a-${userAId}@test.com`})`;
    await sql`INSERT INTO users (id, name, email) VALUES (${userBId}, 'User B', ${`test-b-${userBId}@test.com`})`;
  });

  afterAll(async () => {
    if (sql) {
      // chats/messages cascade from users; deleting the users is enough, but those
      // deletes touch chats under FORCE, so scope each cleanup to its owner.
      await sql`DELETE FROM users WHERE id IN (${userAId}, ${userBId})`;
      await sql.end();
    }
  });

  it('the harness is meaningful: non-superuser role, RLS ENABLED + FORCED on chats, messages, runs, run_events, and chat_deliveries', async () => {
    const [role] =
      await sql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;

    // A superuser or BYPASSRLS role would make every assertion below vacuous.
    expect(role.rolsuper).toBe(false);
    expect(role.rolbypassrls).toBe(false);

    const rows = await sql`
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE relname IN ('chats', 'messages', 'runs', 'run_events', 'chat_deliveries')
      ORDER BY relname`;

    expect(rows.length).toBe(5);

    for (const r of rows) {
      expect(r.relrowsecurity).toBe(true); // ENABLE
      expect(r.relforcerowsecurity).toBe(true); // FORCE — the load-bearing bit
    }
  });

  it('owner A can create and read their own chat', async () => {
    const chatId = crypto.randomUUID();
    await asUser(userAId, async (tx) => {
      await tx`INSERT INTO chats (id, owner_user_id, title) VALUES (${chatId}, ${userAId}, 'Chat A')`;
      const rows = await tx`SELECT id FROM chats WHERE id = ${chatId}`;
      expect(rows.length).toBe(1);
      expect(rows[0].id).toBe(chatId);
      await tx`DELETE FROM chats WHERE id = ${chatId}`;
    });
  });

  // #86 — createIfAbsent powers "first message creates the chat". Prove its semantics under
  // FORCE RLS: first create returns the row (WITH CHECK passes for the current tenant); any id
  // reuse — same tenant OR cross-tenant — conflicts on the PK and returns undefined, so a
  // second tenant can never hijack an already-claimed id.
  it('createIfAbsent: row on first create, undefined on id reuse incl. cross-tenant', async () => {
    const chatId = crypto.randomUUID();

    await db.transaction(async (tx) => {
      await tx.execute(
        dsql`select set_config('app.current_user_id', ${userAId}, true)`,
      );
      const repo = new ChatsRepository(tx);

      const created = await repo.createIfAbsent({
        id: chatId,
        ownerUserId: userAId,
        title: 'First',
      });

      expect(created?.id).toBe(chatId);
      expect(created?.ownerUserId).toBe(userAId);

      // Same id again (still A) → conflict → undefined, no duplicate.
      expect(
        await repo.createIfAbsent({ id: chatId, ownerUserId: userAId }),
      ).toBeUndefined();
    });

    try {
      // B cannot hijack A's id: PK conflict → undefined, and B still cannot read it.
      await db.transaction(async (tx) => {
        await tx.execute(
          dsql`select set_config('app.current_user_id', ${userBId}, true)`,
        );
        const repo = new ChatsRepository(tx);
        expect(
          await repo.createIfAbsent({ id: chatId, ownerUserId: userBId }),
        ).toBeUndefined();
        expect(await repo.findById(chatId, userBId)).toBeUndefined();
      });

      // The chat is unchanged: still owned by A.
      await db.transaction(async (tx) => {
        await tx.execute(
          dsql`select set_config('app.current_user_id', ${userAId}, true)`,
        );
        const repo = new ChatsRepository(tx);
        const mine = await repo.findById(chatId, userAId);
        expect(mine?.ownerUserId).toBe(userAId);
      });
    } finally {
      await asUser(userAId, (tx) => tx`DELETE FROM chats WHERE id = ${chatId}`);
    }
  });

  it('cross-tenant read: owner B cannot see owner A chat (zero rows)', async () => {
    const chatId = crypto.randomUUID();
    await asUser(
      userAId,
      (tx) =>
        tx`INSERT INTO chats (id, owner_user_id, title) VALUES (${chatId}, ${userAId}, 'Private A')`,
    );

    try {
      const rows = await asUser(
        userBId,
        (tx) => tx`SELECT id FROM chats WHERE id = ${chatId}`,
      );

      expect(rows.length).toBe(0);
    } finally {
      await asUser(userAId, (tx) => tx`DELETE FROM chats WHERE id = ${chatId}`);
    }
  });
  it('binding columns remain owner-scoped under FORCE RLS', async () => {
    const chatId = crypto.randomUUID();
    await asUser(
      userAId,
      (tx) =>
        tx`INSERT INTO chats (id, owner_user_id, title, workspace_root, workspace_executor_id, workspace_generation, workspace_told_from) VALUES (${chatId}, ${userAId}, 'Bound A', '/work/a', 'worker-a', 3, '11111111-1111-4111-8111-111111111111')`,
    );

    try {
      const hidden = await asUser(
        userBId,
        (tx) =>
          tx`SELECT workspace_root, workspace_executor_id, workspace_generation, workspace_told_from FROM chats WHERE id = ${chatId}`,
      );

      expect(hidden).toHaveLength(0);

      const attempted = await asUser(
        userBId,
        (tx) =>
          tx`UPDATE chats SET workspace_root = '/work/b', workspace_executor_id = 'worker-b', workspace_generation = 99, workspace_told_from = '22222222-2222-4222-8222-222222222222' WHERE id = ${chatId}`,
      );

      expect(attempted.count).toBe(0);

      const ownerRead = await asUser(
        userAId,
        (tx) =>
          tx`SELECT workspace_root, workspace_executor_id, workspace_generation, workspace_told_from FROM chats WHERE id = ${chatId}`,
      );

      expect(ownerRead).toHaveLength(1);
      expect(ownerRead[0]).toMatchObject({
        workspace_root: '/work/a',
        workspace_executor_id: 'worker-a',
        workspace_generation: 3,
        workspace_told_from: '11111111-1111-4111-8111-111111111111',
      });
    } finally {
      await asUser(userAId, (tx) => tx`DELETE FROM chats WHERE id = ${chatId}`);
    }
  });

  it('messages.parts round-trips AI SDK v5 UIMessage parts via the real repository (write→read equality)', async () => {
    // Exercises the PRODUCTION code path (Drizzle json) inside an RLS-scoped
    // transaction — not hand-rolled SQL — so this proves the column round-trips
    // structured parts exactly as the app writes them.
    const parts = [
      { type: 'text', text: 'Hello round-trip' },
      { type: 'reasoning', text: 'thinking…', extra: { nested: [1, 2, 3] } },
    ];

    await db.transaction(async (tx) => {
      await tx.execute(
        dsql`select set_config('app.current_user_id', ${userAId}, true)`,
      );
      const chatsRepo = new ChatsRepository(tx);
      const messagesRepo = new MessagesRepository(tx);

      const chat = await chatsRepo.create({
        ownerUserId: userAId,
        title: 'RT',
      });

      const created = await messagesRepo.create({
        chatId: chat.id,
        role: 'user',
        senderUserId: userAId,
        parts,
      });

      expect(created.parts).toEqual(parts);

      const [readBack] = await messagesRepo.findByChatId(chat.id, userAId);
      expect(readBack.parts).toEqual(parts);

      await tx.execute(dsql`DELETE FROM chats WHERE id = ${chat.id}`); // cascades to messages
    });
  });

  it('messages.parts keeps the member order a tool input was written with', async () => {
    // `json` stores the text as written; a replay must send the call's input
    // with the members in the order the live step had (design D13).
    const parts = [
      {
        type: 'tool-edit',
        toolCallId: 'call-edit',
        state: 'output-available',
        input: { path: '/work/a.md', oldText: 'before', newText: 'after' },
        output: { replacements: 1, status: 'success' },
        outcome: 'success',
      },
    ];

    await db.transaction(async (tx) => {
      await tx.execute(
        dsql`select set_config('app.current_user_id', ${userAId}, true)`,
      );
      const chatsRepo = new ChatsRepository(tx);
      const messagesRepo = new MessagesRepository(tx);

      const chat = await chatsRepo.create({
        ownerUserId: userAId,
        title: 'Order',
      });

      await messagesRepo.create({
        chatId: chat.id,
        role: 'assistant',
        parts,
      });

      const [readBack] = await messagesRepo.findByChatId(chat.id, userAId);
      expect(readBack.parts).toEqual(parts);
      const [part] = readBack.parts;

      if (
        !isRecord(part) ||
        !isRecord(part['input']) ||
        !isRecord(part['output'])
      ) {
        throw new TypeError('Expected the stored tool part with its input');
      }

      expect(Object.keys(part['input'])).toEqual([
        'path',
        'oldText',
        'newText',
      ]);
      // jsonb would store `status` (the shorter key) first.
      expect(Object.keys(part['output'])).toEqual(['replacements', 'status']);

      await tx.execute(dsql`DELETE FROM chats WHERE id = ${chat.id}`); // cascades to messages
    });
  });

  it('messages.parts reads a row stored as sorted jsonb before the conversion', async () => {
    // The migration casts each pre-existing row through jsonb, whose members
    // are sorted. Replay uses the stored order and restores nothing (design
    // D13); the call still reads and parses.
    const parts = [
      {
        type: 'tool-edit',
        toolCallId: 'call-legacy',
        state: 'output-available',
        input: { path: '/work/a.md', oldText: 'before', newText: 'after' },
        output: { status: 'success', replacements: 1 },
        outcome: 'success',
      },
    ];

    await db.transaction(async (tx) => {
      await tx.execute(
        dsql`select set_config('app.current_user_id', ${userAId}, true)`,
      );
      const chatsRepo = new ChatsRepository(tx);
      const messagesRepo = new MessagesRepository(tx);

      const chat = await chatsRepo.create({
        ownerUserId: userAId,
        title: 'Legacy',
      });

      // A pre-migration write: jsonb sorts the input's members before the
      // column's cast to json keeps that text.
      await tx.execute(
        dsql`INSERT INTO messages (id, chat_id, seq, role, parts) VALUES (${crypto.randomUUID()}, ${chat.id}, 1, 'assistant', ${dsql.param(parts)}::jsonb)`,
      );

      const [readBack] = await messagesRepo.findByChatId(chat.id, userAId);
      expect(readBack.parts).toEqual(parts);
      const [part] = readBack.parts;

      if (!isRecord(part) || !isRecord(part['input'])) {
        throw new TypeError('Expected the stored tool part with its input');
      }

      expect(Object.keys(part['input'])).toEqual([
        'path',
        'newText',
        'oldText',
      ]);

      await tx.execute(dsql`DELETE FROM chats WHERE id = ${chat.id}`); // cascades to messages
    });
  });

  it('messages cross-tenant: owner B cannot see owner A messages (zero rows)', async () => {
    const chatId = crypto.randomUUID();
    const msgId = crypto.randomUUID();

    await asUser(userAId, async (tx) => {
      await tx`INSERT INTO chats (id, owner_user_id, title) VALUES (${chatId}, ${userAId}, 'Private Chat')`;
      await tx`
        INSERT INTO messages (id, chat_id, seq, role, parts)
        VALUES (${msgId}, ${chatId}, 1, 'assistant', ${tx.json([{ type: 'text', text: 'secret' }])})`;
    });

    try {
      const rows = await asUser(
        userBId,
        (tx) => tx`SELECT id FROM messages WHERE id = ${msgId}`,
      );

      expect(rows.length).toBe(0);
    } finally {
      await asUser(userAId, (tx) => tx`DELETE FROM chats WHERE id = ${chatId}`);
    }
  });

  it('checkpoint rows cross-tenant: B cannot read A checkpoint, nor write into A chat', async () => {
    const chatId = crypto.randomUUID();
    const checkpointId = crypto.randomUUID();

    await asUser(userAId, async (tx) => {
      await tx`INSERT INTO chats (id, owner_user_id, title) VALUES (${chatId}, ${userAId}, 'Long Chat')`;
      await tx`
        INSERT INTO messages (id, chat_id, seq, role, parts, absorbed_through_seq)
        VALUES (${checkpointId}, ${chatId}, 11, 'checkpoint', ${tx.json(checkpointParts)}::jsonb, 10)`;

      const owned = await tx<
        Array<{ parts: unknown; absorbed_through_seq: string }>
      >`
        SELECT parts, absorbed_through_seq
        FROM messages
        WHERE id = ${checkpointId}`;

      // postgres.js returns bigint columns as strings.
      expect(Number(owned[0]?.absorbed_through_seq)).toBe(10);
      expect(owned[0]?.parts).toEqual(checkpointParts);
    });

    try {
      const rows = await asUser(
        userBId,
        (tx) => tx`SELECT id, parts FROM messages WHERE id = ${checkpointId}`,
      );

      expect(rows.length).toBe(0);

      await expect(
        asUser(
          userBId,
          (tx) => tx`
            INSERT INTO messages (chat_id, seq, role, parts, absorbed_through_seq)
            VALUES (${chatId}, 20, 'checkpoint', ${tx.json(checkpointParts)}::jsonb, 19)`,
        ),
      ).rejects.toThrow(/row-level security|violates/i);
    } finally {
      await asUser(userAId, (tx) => tx`DELETE FROM chats WHERE id = ${chatId}`);
    }
  });
  it('anonymous public reads exclude checkpoint rows from a public chat', async () => {
    const chatId = crypto.randomUUID();
    const checkpointId = crypto.randomUUID();

    await asUser(userAId, async (tx) => {
      await tx`INSERT INTO chats (id, owner_user_id, visibility, title) VALUES (${chatId}, ${userAId}, 'public', 'Shared')`;
      await tx`
        INSERT INTO messages (chat_id, seq, role, sender_user_id, parts)
        VALUES (${chatId}, 1, 'user', ${userAId}, ${tx.json([{ type: 'text', text: 'public question' }])}::jsonb)`;
      await tx`
        INSERT INTO messages (id, chat_id, seq, role, parts, absorbed_through_seq)
        VALUES (${checkpointId}, ${chatId}, 2, 'checkpoint', ${tx.json(checkpointParts)}::jsonb, 1)`;
    });

    try {
      const rows = await runAsPublic(
        (tx) =>
          tx<
            Array<{ id: string; role: string }>
          >`SELECT id, role FROM messages WHERE chat_id = ${chatId} ORDER BY seq`,
      );

      expect(rows.map((row) => row.role)).toEqual(['user']);
      expect(rows.some((row) => row.id === checkpointId)).toBe(false);
    } finally {
      await asUser(userAId, (tx) => tx`DELETE FROM chats WHERE id = ${chatId}`);
    }
  });

  /**
   * system-provided-skills D4: the frozen skill-catalog baseline lives on the
   * chat row, so it inherits the chat's tenant boundary. Both directions are
   * asserted — an owner who cannot read the row cannot read the baseline
   * either, and the datastore refuses the write rather than trusting the
   * caller's identity argument.
   */
  it('skill baseline cross-tenant: B can neither read nor write A chat baseline', async () => {
    const chatId = crypto.randomUUID();

    const baseline = {
      entries: [
        { name: 'secret-skill', description: 'A private catalog entry' },
      ],
      omitted: 3,
    };

    await asUser(userAId, async (tx) => {
      await tx`INSERT INTO chats (id, owner_user_id, title) VALUES (${chatId}, ${userAId}, 'Chat A')`;
      await tx`
        UPDATE chats
        SET skill_catalog_baseline = ${tx.json(baseline)}::jsonb,
            skill_catalog_rebaked_from = NULL
        WHERE id = ${chatId}`;

      const owned = await tx`
        SELECT skill_catalog_baseline FROM chats WHERE id = ${chatId}`;

      expect(owned[0]?.skill_catalog_baseline).toEqual(baseline);
    });

    try {
      // Read denial: the row itself is invisible, so the baseline is too.
      const rows = await asUser(
        userBId,
        (tx) =>
          tx`SELECT id, skill_catalog_baseline FROM chats WHERE id = ${chatId}`,
      );

      expect(rows).toHaveLength(0);

      // Write denial: a caller cannot rewrite another owner's frozen baseline
      // by naming that chat. This is an UPDATE, so RLS's USING clause filters
      // the row away before WITH CHECK is ever reached — the attempt matches
      // zero rows and reports no error, which is why the value assertion below
      // is the meaningful half rather than a thrown rejection.
      const forged = { entries: [], omitted: 0 };

      const updated = await asUser(
        userBId,
        async (tx) =>
          (
            await tx`UPDATE chats SET skill_catalog_baseline = ${tx.json(forged)}::jsonb WHERE id = ${chatId} RETURNING id`
          ).length,
      );

      expect(updated).toBe(0);

      // The owner's baseline is byte-identical after B's attempt.
      const after = await asUser(
        userAId,
        (tx) =>
          tx`SELECT skill_catalog_baseline FROM chats WHERE id = ${chatId}`,
      );

      expect(after[0]?.skill_catalog_baseline).toEqual(baseline);
    } finally {
      await asUser(userAId, (tx) => tx`DELETE FROM chats WHERE id = ${chatId}`);
    }
  });

  /**
   * model-roles: the Chat's stored selection lives on the chat row and inherits
   * its tenant boundary. B must neither read the selection nor rewrite it by
   * naming A's chat, and A's value must survive B's UPDATE attempt.
   */
  it('model selection cross-tenant: B can neither read nor write A chat selection', async () => {
    const chatId = crypto.randomUUID();
    const selection = { revision: 1, selector: '@coding', effort: 'high' };

    await asUser(userAId, async (tx) => {
      await tx`INSERT INTO chats (id, owner_user_id, title) VALUES (${chatId}, ${userAId}, 'Chat A')`;
      await tx`
        UPDATE chats
        SET model_selection = ${tx.json(selection)}::jsonb
        WHERE id = ${chatId}`;

      const owned = await tx`
        SELECT model_selection FROM chats WHERE id = ${chatId}`;

      expect(owned[0]?.model_selection).toEqual(selection);
    });

    try {
      // Read denial: the row itself is invisible, so its selection is too.
      const rows = await asUser(
        userBId,
        (tx) => tx`SELECT id, model_selection FROM chats WHERE id = ${chatId}`,
      );

      expect(rows).toHaveLength(0);

      // Write denial: RLS's USING clause filters the row away before WITH
      // CHECK is reached, so B's UPDATE matches zero rows and reports no error.
      const forged = { revision: 2, selector: '@fast', effort: null };

      const updated = await asUser(
        userBId,
        async (tx) =>
          (
            await tx`UPDATE chats SET model_selection = ${tx.json(forged)}::jsonb WHERE id = ${chatId} RETURNING id`
          ).length,
      );

      expect(updated).toBe(0);

      // A's selection is byte-identical after B's attempt.
      const after = await asUser(
        userAId,
        (tx) => tx`SELECT model_selection FROM chats WHERE id = ${chatId}`,
      );

      expect(after[0]?.model_selection).toEqual(selection);
    } finally {
      await asUser(userAId, (tx) => tx`DELETE FROM chats WHERE id = ${chatId}`);
    }
  });

  // The follow-up columns are a tenant boundary of their own: a Run must name
  // only its own owner's Run as its source, and only the declared actions.
  it('rejects a source Run of another owner and an unknown follow-up action', async () => {
    const foreignRunId = await asUser(userBId, async (tx) => {
      const [chat] =
        await tx`INSERT INTO chats (owner_user_id, updated_at) VALUES (${userBId}, now()) RETURNING id`;

      assertRowId(chat);

      const [run] =
        await tx`INSERT INTO runs (chat_id, user_id, model_id, selector) VALUES (${chat.id}, ${userBId}, 'system:test', 'system:test') RETURNING id`;

      assertRowId(run);

      return run.id;
    });

    const ownChatId = await asUser(userAId, async (tx) => {
      const [chat] =
        await tx`INSERT INTO chats (owner_user_id, updated_at) VALUES (${userAId}, now()) RETURNING id`;

      assertRowId(chat);

      return chat.id;
    });

    try {
      // 23503 = foreign_key_violation on runs_source_run_id_user_id_fk.
      await expect(
        asUser(
          userAId,
          (tx) =>
            tx`INSERT INTO runs (chat_id, user_id, model_id, selector, source_run_id) VALUES (${ownChatId}, ${userAId}, 'system:test', 'system:test', ${foreignRunId})`,
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // 23514 = check_violation on runs_follow_up_action_check.
      await expect(
        asUser(
          userAId,
          (tx) =>
            tx`INSERT INTO runs (chat_id, user_id, model_id, selector, follow_up_action) VALUES (${ownChatId}, ${userAId}, 'system:test', 'system:test', 'retry')`,
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // Nothing was written by either refusal.
      const rows = await asUser(
        userAId,
        (tx) => tx`SELECT id FROM runs WHERE chat_id = ${ownChatId}`,
      );

      expect(rows).toHaveLength(0);
    } finally {
      await asUser(
        userAId,
        (tx) => tx`DELETE FROM chats WHERE id = ${ownChatId}`,
      );
      await asUser(
        userBId,
        (tx) => tx`DELETE FROM runs WHERE id = ${foreignRunId}`,
      );
    }
  });

  // #666 — verify the ordinary deletion shape carrying both ordinary messages
  // and a checkpoint row. Checkpoints are messages, so the whole tree is one
  // sibling FK cascade under chats.
  it('deleteById removes a chat carrying both messages and a checkpoint', async () => {
    const deleted = await db.transaction(async (tx) => {
      await tx.execute(
        dsql`select set_config('app.current_user_id', ${userAId}, true)`,
      );
      const chatsRepo = new ChatsRepository(tx);
      const messagesRepo = new MessagesRepository(tx);

      const chat = await chatsRepo.create({
        ownerUserId: userAId,
        title: 'Compacted',
      });

      const first = await messagesRepo.create({
        chatId: chat.id,
        role: 'user',
        senderUserId: userAId,
        parts: [{ type: 'text', text: 'below the boundary' }],
      });

      await messagesRepo.create({
        chatId: chat.id,
        role: 'assistant',
        parts: [{ type: 'text', text: 'above the boundary' }],
      });

      await messagesRepo.createCheckpoint({
        chatId: chat.id,
        absorbedThroughSeq: first.seq,
        part: createCompactionCheckpointPart('summary'),
      });

      const removed = await chatsRepo.deleteById(chat.id, userAId);

      const messagesLeft = await tx.execute(
        dsql`SELECT id FROM messages WHERE chat_id = ${chat.id}`,
      );

      return {
        removed,
        messages: messagesLeft.length,
      };
    });

    expect(deleted.removed).toBe(true);
    expect(deleted.messages).toBe(0);
  });

  // #68 — session housekeeping: deleteExpired purges expired/idle rows and
  // leaves live sessions alone. Cross-user by design (sessions carry no RLS —
  // they are consulted pre-authentication; expiry is a global fact).
  it('deleteExpired purges expired sessions and keeps live ones', async () => {
    const repo = new SessionsRepository(db);

    const live = await repo.create({
      userId: userAId,
      tokenHash: `live-${crypto.randomUUID()}`,
      expires: new Date(Date.now() + 60_000),
    });

    const expired = await repo.create({
      userId: userAId,
      tokenHash: `expired-${crypto.randomUUID()}`,
      expires: new Date(Date.now() - 60_000),
    });

    try {
      const purged = await repo.deleteExpired(7 * 24 * 60 * 60 * 1000);
      expect(purged).toBeGreaterThanOrEqual(1);

      // Assert PHYSICAL deletion via the raw table — listForUser filters
      // expired rows anyway, so it would pass even if the delete no-opped.
      const rawRows = await sql`
        SELECT id FROM sessions WHERE id IN (${live.id}, ${expired.id})`;

      const rawIds = rawRows.map(
        // eslint-disable-next-line anti-slop/no-unknown-parameters -- row shape from a raw `sql` template tag (postgres.js), validated inline via the `assertRowId` type-guard call below; an `assert`-named call, a shape the structural exemption's `is[A-Z]`-prefixed pattern doesn't recognize.
        (r: unknown) => {
          assertRowId(r);

          return r.id;
        },
      );

      expect(rawIds).toContain(live.id);
      expect(rawIds).not.toContain(expired.id);
    } finally {
      await repo.deleteByIdForUser(userAId, live.id);
      await repo.deleteByIdForUser(userAId, expired.id);
    }
  });

  // #73 — DB-level in_reply_to integrity: the trigger (migration 0014) rejects

  // #73 — DB-level in_reply_to integrity: the trigger (migration 0013) rejects
  // a reply linked across chats or to a non-user message, no matter which code
  // path writes it. The app enforces this in findTurnState; the DB now does too.
  it('in_reply_to must reference a user message in the same chat (trigger)', async () => {
    const chatOne = crypto.randomUUID();
    const chatTwo = crypto.randomUUID();
    const userMsgInOne = crypto.randomUUID();
    const assistantMsgInOne = crypto.randomUUID();

    try {
      // Arrange inside the try: if a trigger regression rejects even the VALID
      // seed reply below, the finally still removes whatever was created —
      // leaked chats/messages would poison later whole-tenant assertions.
      await asUser(userAId, async (tx) => {
        await tx`INSERT INTO chats (id, owner_user_id, title) VALUES (${chatOne}, ${userAId}, 'One')`;
        await tx`INSERT INTO chats (id, owner_user_id, title) VALUES (${chatTwo}, ${userAId}, 'Two')`;
        await tx`
          INSERT INTO messages (id, chat_id, seq, role, sender_user_id, parts)
          VALUES (${userMsgInOne}, ${chatOne}, 1, 'user', ${userAId}, '[]')`;
        await tx`
          INSERT INTO messages (id, chat_id, seq, role, parts, in_reply_to)
          VALUES (${assistantMsgInOne}, ${chatOne}, 2, 'assistant', '[]', ${userMsgInOne})`;
      });
      // Valid reply (same chat, user-role target) was accepted above. Now the
      // two invalid shapes, both as the OWNING tenant — this is an integrity
      // constraint, not an isolation one.
      await expect(
        asUser(
          userAId,
          (tx) => tx`
            INSERT INTO messages (id, chat_id, seq, role, parts, in_reply_to)
            VALUES (${crypto.randomUUID()}, ${chatTwo}, 1, 'assistant', '[]', ${userMsgInOne})`,
        ),
      ).rejects.toThrow(/user message in the same chat/i);

      await expect(
        asUser(
          userAId,
          (tx) => tx`
            INSERT INTO messages (id, chat_id, seq, role, parts, in_reply_to)
            VALUES (${crypto.randomUUID()}, ${chatOne}, 3, 'assistant', '[]', ${assistantMsgInOne})`,
        ),
      ).rejects.toThrow(/user message in the same chat/i);
    } finally {
      await asUser(userAId, async (tx) => {
        await tx`DELETE FROM chats WHERE id IN (${chatOne}, ${chatTwo})`;
      });
    }
  });

  // #48 — runs/run_events record execution over private conversation content;
  // same tenant boundary as the chat they belong to.
  it('runs/run_events cross-tenant: B cannot read A runs or events, nor write into them', async () => {
    const chatId = crypto.randomUUID();
    const runId = crypto.randomUUID();

    await asUser(userAId, async (tx) => {
      await tx`INSERT INTO chats (id, owner_user_id, title) VALUES (${chatId}, ${userAId}, 'Run Chat')`;
      await tx`INSERT INTO runs (id, chat_id, user_id, model_id, selector) VALUES (${runId}, ${chatId}, ${userAId}, 'system:openai:gpt-5.4-mini', 'system:openai:gpt-5.4-mini')`;
      await tx`INSERT INTO run_events (run_id, event_type, payload) VALUES (${runId}, 'run.created', '{"private": true}')`;
    });

    try {
      const runRows = await asUser(
        userBId,
        (tx) => tx`SELECT id FROM runs WHERE id = ${runId}`,
      );

      expect(runRows.length).toBe(0);

      const eventRows = await asUser(
        userBId,
        (tx) => tx`SELECT sequence FROM run_events WHERE run_id = ${runId}`,
      );

      expect(eventRows.length).toBe(0);

      // Write denial: B cannot forge events onto A's run (fail closed).
      await expect(
        asUser(
          userBId,
          (tx) => tx`
            INSERT INTO run_events (run_id, event_type)
            VALUES (${runId}, 'run.forged')`,
        ),
      ).rejects.toThrow(/row-level security|violates/i);

      // Cancel denial: B's UPDATE matches zero rows under RLS, so A's run is
      // never marked cancelled (the cancel endpoint's own WHERE is the second
      // guard; this proves the datastore alone holds).
      const cancelled = await asUser(
        userBId,
        (tx) => tx`
          UPDATE runs SET cancel_requested_at = now()
          WHERE id = ${runId}
          RETURNING id`,
      );

      expect(cancelled.length).toBe(0);

      const [run] = await asUser(
        userAId,
        (tx) => tx`SELECT cancel_requested_at FROM runs WHERE id = ${runId}`,
      );

      expect(run.cancel_requested_at).toBeNull();
    } finally {
      await asUser(userAId, (tx) => tx`DELETE FROM chats WHERE id = ${chatId}`); // cascades to runs → run_events
    }
  });

  describe('prompt-imports items and prompt-import audit events', () => {
    const IMPORT_RUN_ID = '44444444-4444-4444-8444-444444444444';

    const promptImportParts = [
      {
        type: 'data-context',
        data: {
          v: 1,
          producer: 'prompt-imports',
          form: 'notice',
          runId: IMPORT_RUN_ID,
          payload: {
            imports: [
              {
                locator: 'PRIVATE_IMPORT_LOCATOR.md',
                resolved: '/srv/PRIVATE_IMPORT_RESOLVED/notes.md',
                outcome: 'imported',
              },
            ],
            omitted: ['PRIVATE_IMPORT_OMITTED.md'],
          },
          text: '<system-reminder>PRIVATE_IMPORT_BODY</system-reminder>',
        },
      },
      { type: 'text', text: 'owner question' },
    ];

    const importEventPayload = {
      toolCallId: `prompt-import-${IMPORT_RUN_ID}-attempt-0`,
      toolName: 'read',
      input: { path: '/srv/PRIVATE_IMPORT_RESOLVED/notes.md' },
      origin: 'prompt-import',
    };

    let chatId = '';
    let messageId = '';
    let runId = '';

    /** A's chat: one user message carrying the item, one run with `prompt-import`-origin reads. */
    async function seedImportChat(): Promise<void> {
      chatId = crypto.randomUUID();
      messageId = crypto.randomUUID();
      runId = crypto.randomUUID();
      await asUser(userAId, async (tx) => {
        await tx`INSERT INTO chats (id, owner_user_id, title) VALUES (${chatId}, ${userAId}, 'Import Chat')`;
        await tx`INSERT INTO messages (id, chat_id, seq, role, sender_user_id, parts) VALUES (${messageId}, ${chatId}, 1, 'user', ${userAId}, ${tx.json(promptImportParts)})`;
        await tx`INSERT INTO runs (id, chat_id, user_id, model_id, selector) VALUES (${runId}, ${chatId}, ${userAId}, 'system:openai:gpt-5.4-mini', 'system:openai:gpt-5.4-mini')`;
        await tx`INSERT INTO run_events (run_id, event_type, payload) VALUES (${runId}, 'tool.requested', ${tx.json(importEventPayload)})`;
        await tx`INSERT INTO run_events (run_id, event_type, payload) VALUES (${runId}, 'tool.completed', ${tx.json({ ...importEventPayload, status: 'success', output: { content: 'PRIVATE_IMPORT_BODY' } })})`;
      });
    }

    beforeEach(seedImportChat);
    afterEach(async () => {
      await asUser(userAId, (tx) => tx`DELETE FROM chats WHERE id = ${chatId}`);
    });

    it("B cannot read A's prompt-imports item or its metadata, through SQL or the repositories", async () => {
      const tenant = new TenantDbService(db);

      const owned = await tenant.runAs(userAId, async (tx) => ({
        history: await new MessagesRepository(tx).findByChatId(chatId, userAId),
        stored: await new PromptImportPartsRepository(tx).find({
          id: messageId,
          chatId,
          runId: IMPORT_RUN_ID,
        }),
      }));

      // The owner reads it, so the denials below are not vacuous.
      expect(JSON.stringify(owned.history)).toContain(
        'PRIVATE_IMPORT_LOCATOR.md',
      );
      expect(owned.stored?.data.payload?.omitted).toEqual([
        'PRIVATE_IMPORT_OMITTED.md',
      ]);

      const rows = await asUser(
        userBId,
        (tx) => tx`SELECT id, parts FROM messages WHERE id = ${messageId}`,
      );

      expect(rows).toHaveLength(0);

      const denied = await tenant.runAs(userBId, async (tx) => ({
        history: await new MessagesRepository(tx).findByChatId(chatId, userBId),
        stored: await new PromptImportPartsRepository(tx).find({
          id: messageId,
          chatId,
          runId: IMPORT_RUN_ID,
        }),
      }));

      expect(denied.history).toEqual([]);
      expect(denied.stored).toBeUndefined();
    });

    it("B cannot read, replay, or forge A's prompt-import-origin run events", async () => {
      const tenant = new TenantDbService(db);

      const owned = await tenant.runAs(userAId, (tx) =>
        new RunEventsRepository(tx).listByRunId(runId, userAId),
      );

      expect(owned.map((event) => event.eventType)).toEqual([
        'tool.requested',
        'tool.completed',
      ]);

      const rows = await asUser(
        userBId,
        (tx) =>
          tx`SELECT sequence FROM run_events WHERE run_id = ${runId} AND payload->>'origin' = 'prompt-import'`,
      );

      expect(rows).toHaveLength(0);
      expect(
        await tenant.runAs(userBId, (tx) =>
          new RunEventsRepository(tx).listByRunId(runId, userBId),
        ),
      ).toEqual([]);

      await expect(
        asUser(
          userBId,
          (tx) =>
            tx`INSERT INTO run_events (run_id, event_type, payload) VALUES (${runId}, 'tool.completed', '{"origin":"prompt-import"}'::jsonb)`,
        ),
      ).rejects.toThrow(/row-level security|violates/i);
    });
  });
});

/**
 * Service-level RLS integration — proves the APP layer (ChatsService via
 * TenantDbService.runAs) correctly engages RLS for tenant isolation.
 *
 * This is the acceptance criterion: "ChatsService.createChat({ownerUserId: A})
 * succeeds; listChatsWithLastMessage(A) returns it; listChatsWithLastMessage(B)
 * returns zero of A's chats (and none of A's message previews)."
 */
describeIfDb(
  'ChatsService — app-layer RLS engagement via TenantDbService.runAs',
  () => {
    let sql: SqlClient;
    let db: Db;
    let svc: ChatsService;
    let userAId: string;
    let userBId: string;

    beforeAll(async () => {
      const postgres = await import('postgres');
      const connect = postgres.default ?? postgres;
      const ssl = /sslmode=require/.test(TEST_DB_URL!) ? 'require' : false;
      // max: 2 (see first describe block) so afterAll cleanup can't deadlock against
      // an open transaction on a single pooled connection.
      sql = connect(TEST_DB_URL!, { ssl, max: 2 });
      db = drizzle({ client: sql });
      svc = new ChatsService(
        new TenantDbService(db),
        noopReindexDispatch(),
        noopEmbedDispatch(),
        noopQueryEmbedder(),
      );

      userAId = crypto.randomUUID();
      userBId = crypto.randomUUID();
      await sql`INSERT INTO users (id, name, email) VALUES (${userAId}, 'Svc User A', ${`svc-a-${userAId}@test.com`})`;
      await sql`INSERT INTO users (id, name, email) VALUES (${userBId}, 'Svc User B', ${`svc-b-${userBId}@test.com`})`;
    });

    afterAll(async () => {
      if (sql) {
        await sql`DELETE FROM users WHERE id IN (${userAId}, ${userBId})`;
        await sql.end();
      }
    });

    it('createChat + listChatsWithLastMessage(A) returns the chat created by A', async () => {
      const chat = await svc.createChat({
        ownerUserId: userAId,
        title: 'Service Chat A',
      });

      expect(chat.id).toBeDefined();
      expect(chat.ownerUserId).toBe(userAId);

      const aChats = await svc.listChatsWithLastMessage(userAId);
      const found = aChats.find((c) => c.chat.id === chat.id);
      expect(found).toBeDefined();
      expect(found?.chat.ownerUserId).toBe(userAId);
    });

    it('listChatsWithLastMessage(B) returns zero of A chats or messages (cross-tenant isolation via runAs)', async () => {
      const chat = await svc.createChat({
        ownerUserId: userAId,
        title: 'A-Only Chat',
      });

      // Write a message into A's chat so the latest-message preview join has
      // an actual row to (wrongly) surface if isolation ever regressed.
      await db.transaction(async (tx) => {
        await tx.execute(
          dsql`select set_config('app.current_user_id', ${userAId}, true)`,
        );
        await new MessagesRepository(tx).create({
          id: crypto.randomUUID(),
          chatId: chat.id,
          role: 'user',
          senderUserId: userAId,
          parts: [{ type: 'text', text: 'A-only secret preview' }],
          attachments: [],
        });
      });

      // A sees the chat with its preview — the join is actually exercised.
      const aChats = await svc.listChatsWithLastMessage(userAId);
      const aItem = aChats.find((c) => c.chat.id === chat.id);
      expect(aItem?.lastMessage?.parts).toEqual([
        { type: 'text', text: 'A-only secret preview' },
      ]);

      const bChats = await svc.listChatsWithLastMessage(userBId);
      const leakedChat = bChats.find((c) => c.chat.id === chat.id);

      // B must not see A's chat row via the service.
      expect(leakedChat).toBeUndefined();

      // The service can mask a repository leak (it only looks up previews for
      // B's own chat ids), so prove the message scoping at the repository
      // boundary directly: under B's RLS context, the latest-per-chat query
      // must not return A's message.
      const bLatest = await db.transaction(async (tx) => {
        await tx.execute(
          dsql`select set_config('app.current_user_id', ${userBId}, true)`,
        );

        return new MessagesRepository(tx).findLatestPerOwnedChat(userBId);
      });

      expect(bLatest.find((m) => m.chatId === chat.id)).toBeUndefined();
    });

    it('getChatMessages returns owned history but hides the same chat from another user', async () => {
      const chat = await svc.createChat({
        ownerUserId: userAId,
        title: 'History Chat',
      });

      await db.transaction(async (tx) => {
        await tx.execute(
          dsql`select set_config('app.current_user_id', ${userAId}, true)`,
        );
        const messagesRepo = new MessagesRepository(tx);
        const userMessageId = crypto.randomUUID();
        await messagesRepo.create({
          id: userMessageId,
          chatId: chat.id,
          role: 'user',
          senderUserId: userAId,
          parts: [{ type: 'text', text: 'First' }],
          attachments: [{ type: 'file', name: 'context.txt' }],
        });
        await messagesRepo.create({
          id: crypto.randomUUID(),
          chatId: chat.id,
          role: 'assistant',
          senderUserId: null,
          parts: [{ type: 'text', text: 'Second' }],
          attachments: [],
          usage: { status: 'completed', cachedInputTokens: 1 },
          inReplyTo: userMessageId,
        });
      });

      const aMessages = (
        await svc.getChatMessages(chat.id, userAId, {
          limit: 100,
        })
      )?.messages;

      expect(aMessages).toHaveLength(2);
      expect(aMessages?.[0]).toEqual(
        expect.objectContaining({
          chatId: chat.id,
          seq: expect.any(Number),
          role: 'user',
          senderUserId: userAId,
          parts: [{ type: 'text', text: 'First' }],
          attachments: [{ type: 'file', name: 'context.txt' }],
          usage: null,
          inReplyTo: null,
        }),
      );
      expect(aMessages?.[1]).toEqual(
        expect.objectContaining({
          chatId: chat.id,
          seq: expect.any(Number),
          role: 'assistant',
          senderUserId: null,
          parts: [{ type: 'text', text: 'Second' }],
          attachments: [],
          usage: { status: 'completed', cachedInputTokens: 1 },
          inReplyTo: aMessages?.[0]?.id,
        }),
      );
      expect(aMessages?.[0]?.seq).toBeLessThan(aMessages?.[1]?.seq ?? 0);

      const bResult = await svc.getChatMessages(chat.id, userBId, {
        limit: 100,
      });

      expect(bResult).toBeUndefined();
    });
  },
);
