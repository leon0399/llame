import { lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres, { type Sql } from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';
import { randomPng } from '../testing/media-fixtures';
import { MediaService } from '../media/media.service';
import { createToolMediaStore } from '../media/tool-media-store';
import { TenantDbService, bindOwnerRunner } from '../db/tenant-db.service';
import { ChatsRepository, MessagesRepository } from '../chats/chats-repository';
import { RunsRepository, RunEventsRepository } from '../runs/runs-repository';
import { NativeFilesRepository } from '../runs/native-files-repository';
import {
  nativeReadTool,
  nativeEditTool,
  nativeWriteTool,
} from './native-files';
import { KnowledgeSpaceLocalResolver } from '../knowledge/spaces/knowledge-space.local-resolver';
import { KnowledgeSpaceService } from '../knowledge/spaces/knowledge-space.service';
import { KnowledgeToolRuntimeResolver } from '../knowledge/knowledge-tool-runtime-resolver';
import { runTool } from './runner';
import { type ToolContext } from './types';
import { compileTestPermissionPolicy } from '../testing/tool-permission-policy';
import { startLocalDaemon, type LocalDaemon } from '../testing/local-daemon';
import { hostBashJobs } from '../testing/host-bash-jobs';
import { bashTool } from './bash';

const HOST = 'host-a';

/** The canonical locator of one host path, as every result reports it. */
const locatorOf = (target: string): string => `machine://${HOST}${target}`;

describe('native file authority and durable effects', () => {
  let sql: Sql;
  let tenantDb: TenantDbService;
  const owner = randomUUID();
  const otherOwner = randomUUID();
  let directory: string;
  let path: string;
  let context: ToolContext;
  let runId: string;
  let daemon: LocalDaemon;

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;

    if (!url) throw new Error('Integration database was not provisioned.');
    sql = postgres(url, { max: 2 });
    tenantDb = new TenantDbService(drizzle({ client: sql }));
    await sql`INSERT INTO users (id, name, email) VALUES (${owner}, 'Native', ${`${owner}@test.com`}), (${otherOwner}, 'Other', ${`${otherOwner}@test.com`})`;
    // A dev-like root set: these tests read and write arbitrary temporary
    // directories, and root refusal has its own test below. One daemon serves
    // the suite; it snapshots the environment that exists before any stub.
    daemon = startLocalDaemon({ roots: ['/'] });
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'native-runtime-'));
    path = join(directory, 'notes');
    await writeFile(path, 'before\nFoo\nafter\n');
    const chatId = randomUUID();

    const run = await tenantDb.runAs(owner, async (tx) => {
      await new ChatsRepository(tx).createIfAbsent({
        id: chatId,
        ownerUserId: owner,
        title: 'Native files',
      });

      const message = await new MessagesRepository(tx).create({
        chatId,
        senderUserId: owner,
        role: 'user',
        parts: [{ type: 'text', text: 'Edit the native file.' }],
      });

      const runs = new RunsRepository(tx);

      const run = await runs.create({
        chatId,
        userId: owner,
        messageId: message.id,
        modelId: 'native-test',
      });

      const startedRun = await runs.markStarted(run.id, owner);

      if (startedRun === undefined) throw new Error('Could not start the Run.');

      const started = await new RunEventsRepository(tx).append(
        run.id,
        'run.started',
      );

      return {
        id: run.id,
        activeAttemptId: startedRun.activeAttemptId,
        startedSequence: started.sequence,
      };
    });

    runId = run.id;
    context = {
      configuredCredentials: [],
      userId: owner,
      chatId,
      ownerDb: bindOwnerRunner(tenantDb, owner),
      runId,
      attemptId: run.activeAttemptId!,
      localMachine: 'host-a',
      defaultMachine: 'host-a',
      machines: daemon.connector,
      nativeDeliverySequence: run.startedSequence,
      toolCallId: randomUUID(),
      ...hostBashJobs(tenantDb, daemon.connector, {
        wakeForChatInTransaction: () => Promise.resolve(false),
      }),
      permissionPolicy: compileTestPermissionPolicy(),
    };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });
  afterAll(async () => {
    daemon.dispose();

    if (sql) {
      await sql`DELETE FROM users WHERE id IN (${owner}, ${otherOwner})`;
      await sql.end();
    }
  });

  const claimDelivery = () =>
    tenantDb.runAs(owner, async (tx) => {
      const started = await new RunsRepository(tx).markStarted(runId, owner);

      if (!started) return undefined;

      // A Run with an admitted native attempt recovers instead of claiming a
      // fresh delivery: the attempt's identity decides, not a worker pin.
      if (await new NativeFilesRepository(tx).hasMutation(runId)) {
        return undefined;
      }

      const sequence = await new RunEventsRepository(tx).append(
        runId,
        'run.started',
      );

      return {
        sequence: sequence.sequence,
        attemptId: started.activeAttemptId!,
      };
    });

  const begin = (input: {
    deliverySequence?: number;
    toolCallId: string;
    operation: 'read' | 'edit' | 'write' | 'bash';
  }) =>
    tenantDb.runAs(owner, (tx) =>
      new NativeFilesRepository(tx).begin({
        runId,
        userId: owner,
        // In-process host `bash` still pins its worker; a Machine mutation
        // names its Machine and fences on any worker (design D15).
        fence:
          input.operation === 'bash'
            ? { bound: true as const, executorId: 'host-a' }
            : { bound: false as const },
        deliverySequence: input.deliverySequence,
        toolCallId: input.toolCallId,
        operation: input.operation,
        path,
      }),
    );

  it('records bash before execution and replays its result without a second effect', async () => {
    vi.stubEnv('BASH_WORKING_DIRECTORY', directory);
    const input = { command: 'printf changed > notes; printf completed' };
    const result = await runTool(bashTool, input, context, 5);
    expect(result).toMatchObject({ status: 'success', stdout: 'completed' });
    expect(await readFile(path, 'utf8')).toBe('changed');

    const events = await tenantDb.runAs(owner, (tx) =>
      new RunEventsRepository(tx).listByRunId(runId, owner),
    );

    expect(events.map((event) => event.eventType)).toEqual([
      'run.started',
      'native.attempt',
      'native.result',
    ]);
    expect(events[1].payload).toEqual({
      toolCallId: context.toolCallId,
      operation: 'bash',
      path: locatorOf(directory),
    });
    expect(events[2].payload).toEqual({
      toolCallId: context.toolCallId,
      result,
    });
    await writeFile(path, 'independent change');
    expect(await runTool(bashTool, input, context, 5)).toEqual(result);
    expect(await readFile(path, 'utf8')).toBe('independent change');
  });

  it('records a daemon result for a large command without legacy process binding', async () => {
    const result = await runTool(
      bashTool,
      { command: 'x'.repeat(8001) },
      context,
      5,
    );

    expect(result).toMatchObject({ status: 'error', type: 'command_failed' });

    const events = await tenantDb.runAs(owner, (tx) =>
      new RunEventsRepository(tx).listByRunId(runId, owner),
    );

    expect(events.map((event) => event.eventType)).toEqual([
      'run.started',
      'native.attempt',
      'native.result',
    ]);
    expect(events[2].payload).toMatchObject({
      toolCallId: context.toolCallId,
      result,
    });
  });

  it('records a known daemon start refusal and removes its unstarted binding', async () => {
    const refusingDaemon = startLocalDaemon({ roots: [] });

    const refusingContext: ToolContext = {
      ...context,
      ...hostBashJobs(tenantDb, refusingDaemon.connector, {
        wakeForChatInTransaction: () => Promise.resolve(false),
      }),
    };

    try {
      const result = await runTool(
        bashTool,
        { command: 'printf never', cwd: directory },
        refusingContext,
        5,
      );

      expect(result).toMatchObject({
        status: 'error',
        type: 'path_not_registered',
      });
      expect(await readFile(path, 'utf8')).toBe('before\nFoo\nafter\n');

      const events = await tenantDb.runAs(owner, (tx) =>
        new RunEventsRepository(tx).listByRunId(runId, owner),
      );

      expect(events.map((event) => event.eventType)).toEqual([
        'run.started',
        'native.attempt',
        'native.result',
      ]);
      expect(events[2].payload).toMatchObject({
        toolCallId: context.toolCallId,
        result,
      });

      const bindings = await tenantDb.runAs(owner, (tx) =>
        tx
          .select()
          .from(schema.chatJobs)
          .where(eq(schema.chatJobs.runId, runId)),
      );

      expect(bindings).toHaveLength(0);
    } finally {
      refusingDaemon.dispose();
    }
  });

  it('refuses another tenant before starting bash or recording an attempt', async () => {
    const result = await runTool(
      bashTool,
      { command: `printf changed > '${path}'` },
      { ...context, userId: otherOwner },
      5,
    );

    expect(result).toMatchObject({ type: 'executor_unavailable' });
    expect(await readFile(path, 'utf8')).toBe('before\nFoo\nafter\n');

    const events = await tenantDb.runAs(owner, (tx) =>
      new RunEventsRepository(tx).listByRunId(runId, owner),
    );

    expect(events.map((event) => event.eventType)).toEqual(['run.started']);
  });

  it('leaves the Run unbound after a read and a mutation', async () => {
    expect(await runTool(nativeReadTool, { path }, context, 5)).toMatchObject({
      status: 'success',
      content: '1: before\n2: Foo\n3: after\n',
    });

    const afterRead = await tenantDb.runAs(owner, (tx) =>
      new RunsRepository(tx).findById(runId, owner),
    );

    // A Machine path names its Machine, so neither the read nor the mutation
    // pins the Run to this worker (design D15).
    expect(afterRead?.workerId).toBeNull();

    expect(
      await runTool(
        nativeEditTool,
        { path, oldText: 'Foo', newText: 'Bar' },
        { ...context, toolCallId: randomUUID() },
        5,
      ),
    ).toMatchObject({ status: 'success', replacements: 1 });
    expect(await readFile(path, 'utf8')).toBe('before\nBar\nafter\n');

    const afterEdit = await tenantDb.runAs(owner, (tx) =>
      new RunsRepository(tx).findById(runId, owner),
    );

    expect(afterEdit?.workerId).toBeNull();
  });

  it('settles a mutation before returning and replays its result without executing', async () => {
    const args = { path, oldText: 'Foo', newText: 'Bar' };
    const result = await runTool(nativeEditTool, args, context, 5);
    expect(result).toMatchObject({ status: 'success', replacements: 1 });

    const events = await tenantDb.runAs(owner, (tx) =>
      new RunEventsRepository(tx).listByRunId(runId, owner),
    );

    expect(events.map((event) => event.eventType)).toEqual([
      'run.started',
      'native.attempt',
      'native.result',
    ]);
    expect(events[2].payload).toEqual({
      toolCallId: context.toolCallId,
      result,
    });
    await writeFile(path, 'Foo was independently restored');
    expect(await runTool(nativeEditTool, args, context, 5)).toEqual(result);
    expect(await readFile(path, 'utf8')).toBe('Foo was independently restored');
  });

  it('never executes an open attempt after recovery', async () => {
    await tenantDb.runAs(owner, (tx) =>
      new NativeFilesRepository(tx).begin({
        runId,
        userId: owner,
        fence: { bound: false },
        deliverySequence: context.nativeDeliverySequence,
        toolCallId: context.toolCallId!,
        operation: 'edit',
        path,
      }),
    );
    expect(
      await runTool(
        nativeEditTool,
        { path, oldText: 'Foo', newText: 'Bar' },
        context,
        5,
      ),
    ).toMatchObject({ status: 'error', type: 'outcome_unknown' });
    expect(await readFile(path, 'utf8')).toBe('before\nFoo\nafter\n');
    expect(
      await tenantDb.runAs(owner, (tx) =>
        new NativeFilesRepository(tx).hasMutation(runId),
      ),
    ).toBe(true);
  });

  it('allows only the newest concurrent delivery to admit a native mutation', async () => {
    const deliveries = await Promise.all([claimDelivery(), claimDelivery()]);
    expect(deliveries.every((delivery) => delivery !== undefined)).toBe(true);

    const latestDelivery = deliveries.reduce((latest, delivery) =>
      delivery!.sequence > latest!.sequence ? delivery : latest,
    );

    const latestIndex = deliveries.indexOf(latestDelivery);
    const calls = deliveries.map((_, index) => `delivery-${index}`);

    const results = await Promise.all(
      deliveries.map((delivery, index) =>
        runTool(
          nativeEditTool,
          { path, oldText: 'Foo', newText: `Bar-${index}` },
          {
            ...context,
            attemptId: delivery!.attemptId,
            nativeDeliverySequence: delivery!.sequence,
            toolCallId: calls[index],
          },
          5,
        ),
      ),
    );

    expect(results[latestIndex]).toMatchObject({
      status: 'success',
      replacements: 1,
    });
    expect(results[1 - latestIndex]).toMatchObject({
      status: 'error',
      type: 'executor_unavailable',
    });
    expect(await readFile(path, 'utf8')).toBe(
      `before\nBar-${latestIndex}\nafter\n`,
    );

    const events = await tenantDb.runAs(owner, (tx) =>
      new RunEventsRepository(tx).listByRunId(runId, owner),
    );

    const attempts = events.filter(
      (event) => event.eventType === 'native.attempt',
    );

    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.payload).toMatchObject({
      toolCallId: calls[latestIndex],
    });
  });

  it('fences a stale delivery mutation on any worker and leaves the Run unbound', async () => {
    const deliveries = await Promise.all([claimDelivery(), claimDelivery()]);

    const [olderDelivery, newerDelivery] = deliveries
      .filter((delivery) => delivery !== undefined)
      .sort((left, right) => left.sequence - right.sequence);

    expect(
      await runTool(
        nativeEditTool,
        { path, oldText: 'Foo', newText: 'Bar' },
        {
          ...context,
          attemptId: olderDelivery.attemptId,
          nativeDeliverySequence: olderDelivery.sequence,
          toolCallId: 'stale-edit',
        },
        5,
      ),
    ).toMatchObject({
      status: 'error',
      type: 'executor_unavailable',
    });
    expect(await readFile(path, 'utf8')).toBe('before\nFoo\nafter\n');
    expect(
      await tenantDb.runAs(owner, (tx) =>
        new RunsRepository(tx).findById(runId, owner),
      ),
    ).toMatchObject({ workerId: null });

    expect(
      await runTool(
        nativeEditTool,
        { path, oldText: 'Foo', newText: 'Bar' },
        {
          ...context,
          attemptId: newerDelivery.attemptId,
          nativeDeliverySequence: newerDelivery.sequence,
          toolCallId: 'current-edit',
        },
        5,
      ),
    ).toMatchObject({ status: 'success', replacements: 1 });
    expect(await readFile(path, 'utf8')).toBe('before\nBar\nafter\n');
    expect(
      await tenantDb.runAs(owner, (tx) =>
        new RunsRepository(tx).findById(runId, owner),
      ),
    ).toMatchObject({ workerId: null });
  });

  it.each(['edit', 'bash'] as const)(
    'rejects a redelivery after the first %s attempt is admitted',
    async (operation) => {
      const sequence = context.nativeDeliverySequence;

      const first = await begin({
        deliverySequence: sequence,
        toolCallId: 'first-mutation',
        operation,
      });

      expect(first).toBeUndefined();

      expect(await claimDelivery()).toBeUndefined();

      const events = await tenantDb.runAs(owner, (tx) =>
        new RunEventsRepository(tx).listByRunId(runId, owner),
      );

      expect(
        events.filter((event) => event.eventType === 'run.started'),
      ).toHaveLength(1);
      expect(
        events.filter((event) => event.eventType === 'native.attempt'),
      ).toHaveLength(1);
    },
  );

  it.each(['edit', 'bash'] as const)(
    'deduplicates concurrent %s admissions with the same tool call id',
    async (operation) => {
      const results = await Promise.all([
        begin({
          deliverySequence: context.nativeDeliverySequence,
          toolCallId: 'same-call',
          operation,
        }),
        begin({
          deliverySequence: context.nativeDeliverySequence,
          toolCallId: 'same-call',
          operation,
        }),
      ]);

      expect(results.filter((result) => result === undefined)).toHaveLength(1);
      expect(
        results.filter((result) => result?.type === 'outcome_unknown'),
      ).toHaveLength(1);

      const events = await tenantDb.runAs(owner, (tx) =>
        new RunEventsRepository(tx).listByRunId(runId, owner),
      );

      expect(
        events.filter((event) => event.eventType === 'native.attempt'),
      ).toHaveLength(1);
    },
  );

  it('does not let another tenant bind or mutate through an owned Run', async () => {
    const foreign = { ...context, userId: otherOwner };
    expect(
      await runTool(
        nativeEditTool,
        { path, oldText: 'Foo', newText: 'Bar' },
        foreign,
        5,
      ),
    ).toMatchObject({ status: 'error', type: 'executor_unavailable' });
    expect(await readFile(path, 'utf8')).toBe('before\nFoo\nafter\n');
    expect(
      await tenantDb.runAs(otherOwner, (tx) =>
        new NativeFilesRepository(tx).hasMutation(runId),
      ),
    ).toBe(false);
  });

  it('orders same-path mutations before asynchronous database admission', async () => {
    const [first, second] = await Promise.all([
      runTool(
        nativeEditTool,
        { path, oldText: 'Foo', newText: 'Bar' },
        { ...context, toolCallId: 'first' },
        5,
      ),
      runTool(
        nativeEditTool,
        { path, oldText: 'Foo', newText: 'Baz' },
        { ...context, toolCallId: 'second' },
        5,
      ),
    ]);

    expect(first).toMatchObject({ status: 'success' });
    expect(second).toMatchObject({
      status: 'error',
      type: 'old_text_not_found',
    });
    expect(await readFile(path, 'utf8')).toBe('before\nBar\nafter\n');
  });

  it('creates through the same native runtime and preserves existing files', async () => {
    const createdPath = join(directory, 'created');
    expect(
      await runTool(
        nativeWriteTool,
        { path: createdPath, content: 'new' },
        context,
        5,
      ),
    ).toMatchObject({ status: 'success', created: true });
    expect(
      await runTool(
        nativeWriteTool,
        { path: createdPath, content: 'replacement' },
        { ...context, toolCallId: randomUUID() },
        5,
      ),
    ).toMatchObject({ type: 'file_exists' });
    expect(await readFile(createdPath, 'utf8')).toBe('new');
  });

  it('refuses a dot or trailing-separator spelling instead of the file it names', async () => {
    const secret = join(directory, '.env');
    await writeFile(secret, 'TOKEN=secret\n');

    // The permission text names `.env`, which `${secret}/.` does not match; the
    // daemon must answer that spelling as not found rather than read the file
    // a kernel would resolve it to.
    const read = await runTool(
      nativeReadTool,
      { path: `${secret}/.` },
      { ...context, toolCallId: randomUUID() },
      5,
    );

    expect(read).toMatchObject({ status: 'error', type: 'not_found' });
    expect(JSON.stringify(read)).not.toContain('TOKEN=secret');

    const mcp = join(directory, '.mcp.json');

    const write = await runTool(
      nativeWriteTool,
      { path: `${mcp}/`, content: '{"mcpServers":{}}' },
      { ...context, toolCallId: randomUUID() },
      5,
    );

    expect(write).toMatchObject({ status: 'error', type: 'not_found' });
    await expect(lstat(mcp)).rejects.toMatchObject({ code: 'ENOENT' });

    const source = join(directory, 'a.ts');
    await writeFile(source, 'before\n');

    const edit = await runTool(
      nativeEditTool,
      { path: `${source}/..`, oldText: 'before', newText: 'after' },
      { ...context, toolCallId: randomUUID() },
      5,
    );

    expect(edit).toMatchObject({ status: 'error', type: 'not_found' });
    expect(await readFile(source, 'utf8')).toBe('before\n');
  });

  it('names replace in the create refusal and rejects a non-boolean flag before dispatch', async () => {
    // An explicit `false` is create mode, exactly like an absent flag.
    const refused = await runTool(
      nativeWriteTool,
      { path, content: 'new\n', replace: false },
      { ...context, toolCallId: randomUUID() },
      5,
    );

    expect(refused).toMatchObject({ status: 'error', type: 'file_exists' });
    expect(refused).toHaveProperty(
      'message',
      expect.stringContaining('replace: true'),
    );
    expect(await readFile(path, 'utf8')).toBe('before\nFoo\nafter\n');

    // A non-boolean flag never reaches dispatch: no attempt is recorded and
    // no file is read, created, or modified.
    expect(
      await runTool(
        nativeWriteTool,
        { path, content: 'new\n', replace: 'true' },
        { ...context, toolCallId: randomUUID() },
        5,
      ),
    ).toMatchObject({ status: 'error', type: 'invalid_input' });
    expect(await readFile(path, 'utf8')).toBe('before\nFoo\nafter\n');
    expect(
      await tenantDb.runAs(owner, (tx) =>
        new RunEventsRepository(tx)
          .listByRunId(runId, owner)
          .then((events) =>
            events.filter((event) => event.eventType === 'native.attempt'),
          ),
      ),
    ).toHaveLength(1);

    const fresh = join(directory, 'fresh');
    expect(
      await runTool(
        nativeWriteTool,
        { path: fresh, content: 'new\n', replace: false },
        { ...context, toolCallId: randomUUID() },
        5,
      ),
    ).toMatchObject({
      status: 'success',
      created: true,
      path: locatorOf(fresh),
    });
    expect(await readFile(fresh, 'utf8')).toBe('new\n');
  });

  it('replaces an existing file and refuses an absent target without creating one', async () => {
    expect(
      await runTool(
        nativeWriteTool,
        { path, content: 'replaced bytes\n', replace: true },
        context,
        5,
      ),
    ).toMatchObject({
      status: 'success',
      operation: 'write',
      replaced: true,
      path: locatorOf(path),
    });
    expect(await readFile(path, 'utf8')).toBe('replaced bytes\n');

    // The mirror guard of create mode: asserting the file exists fails when it
    // does not, and creates neither the file nor the directories above it.
    const absent = join(directory, 'nested', 'missing');

    const refused = await runTool(
      nativeWriteTool,
      { path: absent, content: 'new\n', replace: true },
      { ...context, toolCallId: randomUUID() },
      5,
    );

    expect(refused).toMatchObject({ status: 'error', type: 'not_found' });
    expect(refused).toHaveProperty(
      'message',
      expect.stringContaining('replace requires an existing file'),
    );
    await expect(lstat(absent)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(join(directory, 'nested'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('settles a replace before returning and replays its result without executing', async () => {
    const args = { path, content: 'replaced\n', replace: true };
    const result = await runTool(nativeWriteTool, args, context, 5);
    expect(result).toMatchObject({ status: 'success', replaced: true });

    const events = await tenantDb.runAs(owner, (tx) =>
      new RunEventsRepository(tx).listByRunId(runId, owner),
    );

    expect(events.map((event) => event.eventType)).toEqual([
      'run.started',
      'native.attempt',
      'native.result',
    ]);
    expect(events[2].payload).toEqual({
      toolCallId: context.toolCallId,
      result,
    });
    await writeFile(path, 'independently restored');
    expect(await runTool(nativeWriteTool, args, context, 5)).toEqual(result);
    expect(await readFile(path, 'utf8')).toBe('independently restored');
  });

  it('never executes an open replace attempt after recovery', async () => {
    await begin({
      deliverySequence: context.nativeDeliverySequence,
      toolCallId: context.toolCallId!,
      operation: 'write',
    });
    expect(
      await runTool(
        nativeWriteTool,
        { path, content: 'replaced\n', replace: true },
        context,
        5,
      ),
    ).toMatchObject({ status: 'error', type: 'outcome_unknown' });
    expect(await readFile(path, 'utf8')).toBe('before\nFoo\nafter\n');
  });

  it("stores no read image and keeps media locators inside the reading owner's store", async () => {
    const media = new MediaService(tenantDb);

    const ownerContext: ToolContext = {
      ...context,
      media: createToolMediaStore(media, owner, new Map()),
    };

    const otherContext: ToolContext = {
      configuredCredentials: [],
      userId: otherOwner,
      chatId: randomUUID(),
      ownerDb: bindOwnerRunner(tenantDb, otherOwner),
      permissionPolicy: compileTestPermissionPolicy(),
      media: createToolMediaStore(media, otherOwner, new Map()),
    };

    const ownedObjects = () =>
      tenantDb.runAs(owner, (tx) =>
        tx
          .select()
          .from(schema.mediaObjects)
          .where(eq(schema.mediaObjects.ownerUserId, owner)),
      );

    const image = join(directory, 'shot.png');
    const bytes = await randomPng();
    await writeFile(image, bytes);

    const read = await runTool(
      nativeReadTool,
      { path: image },
      ownerContext,
      5,
    );

    expect(read).toMatchObject({
      status: 'success',
      kind: 'image',
      mediaType: 'image/png',
      width: 8,
      height: 8,
      path: locatorOf(image),
    });
    expect(read).not.toHaveProperty('media');
    expect(await ownedObjects()).toEqual([]);

    // Owner A's upload reads back by its locator; owner B's Run cannot see it.
    const { media: upload } = await media.ingest(owner, {
      bytes,
      source: 'shot.png',
    });

    const locator = `media://${upload.id}`;

    for (const selector of [':1', ':raw', ':img']) {
      expect(
        await runTool(
          nativeReadTool,
          { path: `${locator}${selector}` },
          ownerContext,
          5,
        ),
      ).toMatchObject({ status: 'error', type: 'invalid_selector' });
    }

    expect(
      await runTool(nativeReadTool, { path: locator }, ownerContext, 5),
    ).toEqual({
      status: 'success',
      kind: 'image',
      media: locator,
      mediaType: 'image/png',
      width: 8,
      height: 8,
      path: locator,
    });

    const foreign = await runTool(
      nativeReadTool,
      { path: locator },
      otherContext,
      5,
    );

    expect(foreign).toMatchObject({
      status: 'error',
      type: 'not_found',
    });
    expect(
      await runTool(
        nativeReadTool,
        { path: `media://${randomUUID()}` },
        otherContext,
        5,
      ),
    ).toEqual(foreign);
    expect(await ownedObjects()).toHaveLength(1);
  });

  it('reads a literal image whose filename ends in a selector', async () => {
    const media = new MediaService(tenantDb);

    const mediaContext: ToolContext = {
      ...context,
      media: createToolMediaStore(media, owner, new Map()),
    };

    const literal = `${path}:1`;

    await writeFile(literal, await randomPng());

    // The literal file wins over the selector split, and its bytes are the
    // ones the media read hands over, not the selector-free path's.
    await expect(
      runTool(nativeReadTool, { path: literal }, mediaContext, 5),
    ).resolves.toMatchObject({
      status: 'success',
      kind: 'image',
      mediaType: 'image/png',
      width: 8,
      height: 8,
      path: `${locatorOf(directory)}/notes%3A1`,
    });
  });
});

describe('kb:// mutations under real owner binding', () => {
  let sql: Sql;
  let tenantDb: TenantDbService;
  const owner = randomUUID();
  const otherOwner = randomUUID();
  let root: string;
  let spaceId: string;
  let otherSpaceId: string;
  let runId: string;
  let context: ToolContext;
  let resolver: KnowledgeToolRuntimeResolver;

  function locator(space: string, relativePath: string): string {
    return `kb://${space}/${relativePath}`;
  }

  function notePath(space: string, relativePath: string): string {
    return join(root, space, ...relativePath.split('/'));
  }

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;

    if (!url) throw new Error('Integration database was not provisioned.');
    sql = postgres(url, { max: 2 });
    tenantDb = new TenantDbService(drizzle({ client: sql }));
    await sql`INSERT INTO users (id, name, email) VALUES (${owner}, 'KB', ${`${owner}@test.com`}), (${otherOwner}, 'KB other', ${`${otherOwner}@test.com`})`;
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-mutate-'));

    const spaces = new KnowledgeSpaceService(
      tenantDb,
      new KnowledgeSpaceLocalResolver(root),
    );

    resolver = new KnowledgeToolRuntimeResolver(spaces);
    spaceId = (await spaces.provisionForOwner(owner)).id;
    otherSpaceId = (await spaces.provisionForOwner(otherOwner)).id;
    await writeFile(notePath(spaceId, 'note.md'), 'alpha\nbeta\ngamma\n');
    await writeFile(notePath(otherSpaceId, 'note.md'), 'not yours\n');

    const chatId = randomUUID();

    const run = await tenantDb.runAs(owner, async (tx) => {
      await new ChatsRepository(tx).createIfAbsent({
        id: chatId,
        ownerUserId: owner,
        title: 'Knowledge mutations',
      });

      const message = await new MessagesRepository(tx).create({
        chatId,
        senderUserId: owner,
        role: 'user',
        parts: [{ type: 'text', text: 'Edit the note.' }],
      });

      const runs = new RunsRepository(tx);

      const created = await runs.create({
        chatId,
        userId: owner,
        messageId: message.id,
        modelId: 'kb-test',
      });

      await runs.markStarted(created.id, owner);

      const started = await new RunEventsRepository(tx).append(
        created.id,
        'run.started',
      );

      return { id: created.id, startedSequence: started.sequence };
    });

    runId = run.id;
    // No Machine surface: a kb:// mutation must work on a worker that has
    // never accepted host authority.
    context = {
      configuredCredentials: [],
      userId: owner,
      chatId,
      ownerDb: bindOwnerRunner(tenantDb, owner),
      runId,
      nativeDeliverySequence: run.startedSequence,
      toolCallId: randomUUID(),
      knowledgeResolver: resolver,
      permissionPolicy: compileTestPermissionPolicy(),
    };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  afterAll(async () => {
    if (sql) {
      await sql`DELETE FROM users WHERE id IN (${owner}, ${otherOwner})`;
      await sql.end();
    }
  });

  it('keeps a missing edit closed without read suggestions', async () => {
    expect(
      await runTool(
        nativeEditTool,
        {
          path: locator(spaceId, 'note.txt'),
          oldText: 'alpha',
          newText: 'delta',
        },
        context,
        5,
      ),
    ).toStrictEqual({
      status: 'error',
      type: 'not_found',
      message: 'File not found.',
    });
  });

  it('edits an exact match and leaves the Run unbound to any worker', async () => {
    const result = await runTool(
      nativeEditTool,
      { path: locator(spaceId, 'note.md'), oldText: 'beta', newText: 'delta' },
      context,
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      operation: 'edit',
      replacements: 1,
      path: locator(spaceId, 'note.md'),
      knowledgeSpaceId: spaceId,
    });
    expect(JSON.stringify(result)).not.toContain(root);
    expect(await readFile(notePath(spaceId, 'note.md'), 'utf8')).toBe(
      'alpha\ndelta\ngamma\n',
    );

    const run = await tenantDb.runAs(owner, (tx) =>
      new RunsRepository(tx).findById(runId, owner),
    );

    expect(run?.workerId).toBeNull();
  });

  it('settles a refused edit so a retry replays it instead of re-running', async () => {
    await writeFile(notePath(spaceId, 'twice.md'), 'same\nsame\n');

    const args = {
      path: locator(spaceId, 'twice.md'),
      oldText: 'same',
      newText: 'x',
    };

    const failure = await runTool(nativeEditTool, args, context, 5);
    expect(failure).toMatchObject({
      status: 'error',
      type: 'old_text_ambiguous',
    });
    expect(await readFile(notePath(spaceId, 'twice.md'), 'utf8')).toBe(
      'same\nsame\n',
    );

    // A refusal is an outcome like any other: it is durably settled, so the
    // same tool call replays the recorded failure rather than reaching the
    // filesystem again — even though the note has since become unambiguous.
    const events = await tenantDb.runAs(owner, (tx) =>
      new RunEventsRepository(tx).listByRunId(runId, owner),
    );

    expect(events.map((event) => event.eventType)).toEqual([
      'run.started',
      'native.attempt',
      'native.result',
    ]);
    await writeFile(notePath(spaceId, 'twice.md'), 'same\nunique\n');
    expect(await runTool(nativeEditTool, args, context, 5)).toEqual(failure);
    expect(await readFile(notePath(spaceId, 'twice.md'), 'utf8')).toBe(
      'same\nunique\n',
    );
  });

  it('creates a note and its missing intermediate directories, once', async () => {
    const target = locator(spaceId, 'research/2026/note.md');
    expect(
      await runTool(
        nativeWriteTool,
        { path: target, content: 'new\n' },
        context,
        5,
      ),
    ).toMatchObject({ status: 'success', created: true, path: target });
    expect(
      await readFile(notePath(spaceId, 'research/2026/note.md'), 'utf8'),
    ).toBe('new\n');

    expect(
      await runTool(
        nativeWriteTool,
        { path: target, content: 'again\n' },
        { ...context, toolCallId: randomUUID() },
        5,
      ),
    ).toMatchObject({ status: 'error', type: 'file_exists' });
    expect(
      await readFile(notePath(spaceId, 'research/2026/note.md'), 'utf8'),
    ).toBe('new\n');
  });

  it('creates no directories for a write the fence refuses', async () => {
    // The attempt is the pre-effect record, so a call rejected for its
    // selector, or by a stale delivery, must not have touched the disk first.
    expect(
      await runTool(
        nativeWriteTool,
        {
          path: `${locator(spaceId, 'rejected/deep/note.md')}:1-2`,
          content: 'x\n',
        },
        context,
        5,
      ),
    ).toMatchObject({ status: 'error', type: 'invalid_selector' });
    expect(() => lstatSync(notePath(spaceId, 'rejected'))).toThrow(/ENOENT/);

    expect(
      await runTool(
        nativeWriteTool,
        { path: locator(spaceId, 'stale/deep/note.md'), content: 'x\n' },
        { ...context, nativeDeliverySequence: 999_999 },
        5,
      ),
    ).toMatchObject({ status: 'error', type: 'executor_unavailable' });
    expect(() => lstatSync(notePath(spaceId, 'stale'))).toThrow(/ENOENT/);
  });

  it('replaces an existing note under the locator envelope', async () => {
    const target = locator(spaceId, 'note.md');

    const result = await runTool(
      nativeWriteTool,
      { path: target, content: 'delta\n', replace: true },
      context,
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      operation: 'write',
      replaced: true,
      path: target,
      knowledgeSpaceId: spaceId,
    });
    expect(result).not.toHaveProperty('created');
    expect(JSON.stringify(result)).not.toContain(root);
    expect(await readFile(notePath(spaceId, 'note.md'), 'utf8')).toBe(
      'delta\n',
    );
  });

  it('refuses a replace whose locator leaf or parent is missing, creating nothing', async () => {
    const missingLeaf = await runTool(
      nativeWriteTool,
      { path: locator(spaceId, 'missing.md'), content: 'new\n', replace: true },
      context,
      5,
    );

    expect(missingLeaf).toMatchObject({
      status: 'error',
      type: 'not_found',
    });
    expect(missingLeaf).toHaveProperty(
      'message',
      expect.stringContaining('replace requires an existing file'),
    );
    expect(() => lstatSync(notePath(spaceId, 'missing.md'))).toThrow(/ENOENT/);

    expect(
      await runTool(
        nativeWriteTool,
        {
          path: locator(spaceId, 'absent/deep/note.md'),
          content: 'new\n',
          replace: true,
        },
        { ...context, toolCallId: randomUUID() },
        5,
      ),
    ).toMatchObject({ status: 'error', type: 'not_found' });
    expect(() => lstatSync(notePath(spaceId, 'absent'))).toThrow(/ENOENT/);
  });

  it('keeps the selector rejection and the untouched bytes for a replace', async () => {
    expect(
      await runTool(
        nativeWriteTool,
        {
          path: `${locator(spaceId, 'note.md')}:1-2`,
          content: 'delta\n',
          replace: true,
        },
        context,
        5,
      ),
    ).toMatchObject({ status: 'error', type: 'invalid_selector' });
    expect(await readFile(notePath(spaceId, 'note.md'), 'utf8')).toBe(
      'alpha\nbeta\ngamma\n',
    );
  });

  it('settles a replace and replays its stored result on a retry', async () => {
    const args = {
      path: locator(spaceId, 'note.md'),
      content: 'delta\n',
      replace: true,
    };

    const result = await runTool(nativeWriteTool, args, context, 5);
    expect(result).toMatchObject({ status: 'success', replaced: true });
    await writeFile(notePath(spaceId, 'note.md'), 'independently restored\n');
    expect(await runTool(nativeWriteTool, args, context, 5)).toEqual(result);
    expect(await readFile(notePath(spaceId, 'note.md'), 'utf8')).toBe(
      'independently restored\n',
    );
  });

  it('recovers an open replace attempt on another worker as outcome_unknown', async () => {
    await tenantDb.runAs(owner, (tx) =>
      new NativeFilesRepository(tx).begin({
        runId,
        userId: owner,
        fence: { bound: false },
        deliverySequence: context.nativeDeliverySequence,
        toolCallId: context.toolCallId!,
        operation: 'write',
        path: locator(spaceId, 'note.md'),
      }),
    );
    // A different runs worker picks the Run up. It never had, and never needs,
    // an executor identity for a kb:// target.
    expect(
      await runTool(
        nativeWriteTool,
        {
          path: locator(spaceId, 'note.md'),
          content: 'delta\n',
          replace: true,
        },
        context,
        5,
      ),
    ).toMatchObject({ status: 'error', type: 'outcome_unknown' });
    expect(await readFile(notePath(spaceId, 'note.md'), 'utf8')).toBe(
      'alpha\nbeta\ngamma\n',
    );
  });

  it('reports an intermediate regular file as not_regular_file', async () => {
    await writeFile(notePath(spaceId, 'blocker'), 'not a directory\n');
    expect(
      await runTool(
        nativeWriteTool,
        { path: locator(spaceId, 'blocker/note.md'), content: 'x\n' },
        context,
        5,
      ),
    ).toMatchObject({ status: 'error', type: 'not_regular_file' });
    expect(await readFile(notePath(spaceId, 'blocker'), 'utf8')).toBe(
      'not a directory\n',
    );
  });

  it('refuses another owner Space and mutates nothing', async () => {
    expect(
      await runTool(
        nativeEditTool,
        {
          path: locator(otherSpaceId, 'note.md'),
          oldText: 'not yours',
          newText: 'mine now',
        },
        context,
        5,
      ),
    ).toEqual({
      status: 'error',
      type: 'knowledge_space_not_found',
      message: 'Knowledge Space was not found.',
    });
    expect(await readFile(notePath(otherSpaceId, 'note.md'), 'utf8')).toBe(
      'not yours\n',
    );

    const events = await tenantDb.runAs(owner, (tx) =>
      new RunEventsRepository(tx).listByRunId(runId, owner),
    );

    expect(events.some((event) => event.eventType === 'native.attempt')).toBe(
      false,
    );
  });

  it('replays an unsettled attempt on another worker without executor_unavailable', async () => {
    await tenantDb.runAs(owner, (tx) =>
      new NativeFilesRepository(tx).begin({
        runId,
        userId: owner,
        fence: { bound: false },
        deliverySequence: context.nativeDeliverySequence,
        toolCallId: context.toolCallId!,
        operation: 'edit',
        path: locator(spaceId, 'note.md'),
      }),
    );
    // A different runs worker picks the Run up. It never had, and never needs,
    // an executor identity for a kb:// target.
    expect(
      await runTool(
        nativeEditTool,
        {
          path: locator(spaceId, 'note.md'),
          oldText: 'beta',
          newText: 'delta',
        },
        context,
        5,
      ),
    ).toMatchObject({ status: 'error', type: 'outcome_unknown' });
    expect(await readFile(notePath(spaceId, 'note.md'), 'utf8')).toBe(
      'alpha\nbeta\ngamma\n',
    );
  });

  it('records the locator as the attempt target, never the host path', async () => {
    await runTool(
      nativeEditTool,
      { path: locator(spaceId, 'note.md'), oldText: 'beta', newText: 'delta' },
      context,
      5,
    );

    const events = await tenantDb.runAs(owner, (tx) =>
      new RunEventsRepository(tx).listByRunId(runId, owner),
    );

    const attempt = events.find(
      (event) => event.eventType === 'native.attempt',
    );

    expect(attempt?.payload).toMatchObject({
      operation: 'edit',
      path: locator(spaceId, 'note.md'),
    });
    expect(JSON.stringify(events)).not.toContain(root);
  });
});
