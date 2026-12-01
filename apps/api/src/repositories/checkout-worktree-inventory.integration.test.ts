import { type IncomingMessage, Server, type ServerResponse } from 'node:http';

import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { type GitWorktreeEntry } from '@workspace/machine-protocol';

import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { checkouts, repositories } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';
import { InstanceConfigService } from '../instance-config/instance-config.service';
import { BUILT_IN_DEFAULTS } from '../instance-config/llame-config';
import { type MachinesConfig } from '../instance-config/machines-config';
import { MachineConnector } from '../machines/machine-connector.service';
import { CanonicalSearchCoverageService } from '../search/canonical-search-activation.service';
import { createProtocolPeer } from '../testing/machine-protocol-peer';
import { cookieOf, expectRegisteredUserId } from '../testing/support';

const MACHINE = 'inventory-test';
const MAIN = `machine://${MACHINE}/srv/main`;
const LINKED = `machine://${MACHINE}/srv/linked`;
const DISCOVERED = `machine://${MACHINE}/srv/discovered`;
const DENIED_LINKED = `machine://${MACHINE}/private/linked`;
const DENIED_DISCOVERED = `machine://${MACHINE}/private/discovered`;
const HEAD = 'a'.repeat(40);
const DENIED_HEAD = 'b'.repeat(40);
const DENIED_BRANCH = 'private-branch';
const DENIED_DISCOVERED_BRANCH = 'private-discovered';

const MACHINES: MachinesConfig = {
  ssh: { knownHostsFile: '/dev/null' },
  local: MACHINE,
  default: MACHINE,
  hosts: { [MACHINE]: {} },
};

type HttpServer = Server<typeof IncomingMessage, typeof ServerResponse>;

type Owner = { readonly id: string; readonly cookie: string };

type CheckoutIds = { readonly main: string; readonly child: string };

const metadataSchema = z.strictObject({
  id: z.guid(),
  repositoryId: z.guid(),
  executorId: z.string(),
  path: z.string(),
  kind: z.enum(['main', 'worktree']),
  parentCheckoutId: z.guid().nullable(),
  chatIds: z.array(z.guid()),
  leaseChatId: z.guid().nullable(),
  removalState: z.enum(['pending', 'unknown', 'incomplete']).nullable(),
});

const observationSchema = z.strictObject({
  state: z.literal('observed'),
  path: z.string(),
  branch: z.string().nullable(),
  head: z.string().nullable(),
  locked: z.boolean(),
  prunable: z.boolean(),
  pathState: z.literal('present'),
});

const registeredSchema = z.strictObject({
  kind: z.literal('registered'),
  checkout: metadataSchema,
  observation: observationSchema,
});

const discoveredSchema = z.strictObject({
  kind: z.literal('discovered'),
  observation: observationSchema,
});

const permissionDeniedSchema = z.strictObject({
  state: z.literal('permission_denied'),
});

const partialRegisteredSchema = z.strictObject({
  kind: z.literal('registered'),
  checkout: metadataSchema,
  observation: permissionDeniedSchema,
});

const partialTreeSchema = z.strictObject({
  main: registeredSchema,
  entries: z.array(partialRegisteredSchema),
  complete: z.boolean(),
  mainRoot: z.string(),
  observedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
});

const treeSchema = z.strictObject({
  main: registeredSchema,
  entries: z.array(
    z.discriminatedUnion('kind', [registeredSchema, discoveredSchema]),
  ),
  complete: z.boolean(),
  mainRoot: z.string(),
  observedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
});

type InventoryMode = 'normal' | 'denied';

describe('checkout worktree inventory HTTP isolation', () => {
  let app: INestApplication;
  let http: HttpServer;
  let tenantDb: TenantDbService;
  let owner: Owner;
  let foreignOwner: Owner;
  let owned: CheckoutIds;
  let foreign: CheckoutIds;
  let mode: InventoryMode = 'normal';

  function worktree(
    path: string,
    canonicalPath = path,
    overrides: Partial<GitWorktreeEntry> = {},
  ): GitWorktreeEntry {
    return {
      path,
      canonicalPath,
      branch: 'main',
      head: HEAD,
      locked: false,
      prunable: false,
      pathState: 'present',
      ...overrides,
    };
  }

  function inventoryEntries(): ReadonlyArray<GitWorktreeEntry> {
    if (mode === 'normal')
      return [worktree(MAIN), worktree(LINKED), worktree(DISCOVERED)];

    return [
      worktree(MAIN),
      worktree(LINKED, DENIED_LINKED, {
        branch: DENIED_BRANCH,
        head: DENIED_HEAD,
      }),
      worktree(DENIED_DISCOVERED, DENIED_DISCOVERED, {
        branch: DENIED_DISCOVERED_BRANCH,
        head: DENIED_HEAD,
      }),
    ];
  }

  const peer = createProtocolPeer({
    roots: ['/srv'],
    methods: ['git.worktreeList'],
    answers: {
      'fs.stat': {
        value: { kind: 'directory', isLink: false, realPath: '/srv/main' },
      },
    },
    answer: (call) =>
      call.method === 'git.worktreeList'
        ? {
            value: {
              status: 'ok',
              mainRoot: MAIN,
              observedAt: '2026-11-30T12:00:00.000Z',
              expiresAt: '2026-11-30T12:00:05.000Z',
              complete: true,
              worktrees: inventoryEntries(),
            },
          }
        : undefined,
  });

  function daemonRequests(): Array<string> {
    return peer.sessions.flatMap((session) => session.requests);
  }

  async function registerOwner(): Promise<Owner> {
    const response = await request(http)
      .post('/auth/v1/register')
      .send({
        email: `inventory-${crypto.randomUUID()}@test.com`,
        password: 'password123',
        name: 'Inventory owner',
      })
      .expect(201);

    const body: unknown = response.body;
    expectRegisteredUserId(body);

    return { id: body.user.id, cookie: cookieOf(response) };
  }

  async function seed(
    ownerId: string,
    childPath: string,
  ): Promise<CheckoutIds> {
    return tenantDb.runAs(ownerId, async (tx) => {
      const repositoryId = crypto.randomUUID();
      const mainId = crypto.randomUUID();
      const childId = crypto.randomUUID();
      await tx.insert(repositories).values({
        id: repositoryId,
        ownerUserId: ownerId,
        displayName: 'Inventory repository',
      });
      await tx.insert(checkouts).values({
        id: mainId,
        ownerUserId: ownerId,
        repositoryId,
        executorId: MACHINE,
        path: MAIN,
        kind: 'main',
        origin: 'registered',
      });
      await tx.insert(checkouts).values({
        id: childId,
        ownerUserId: ownerId,
        repositoryId,
        executorId: MACHINE,
        path: childPath,
        kind: 'worktree',
        parentCheckoutId: mainId,
        origin: 'registered',
      });

      return { main: mainId, child: childId };
    });
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CanonicalSearchCoverageService)
      .useValue({ assertReady: () => Promise.resolve() })
      .overrideProvider(InstanceConfigService)
      .useValue({
        config: {
          ...BUILT_IN_DEFAULTS,
          machines: MACHINES,
          tools: {
            ...BUILT_IN_DEFAULTS.tools,
            allowed: ['enter_workspace'],
            permissions: {
              enter_workspace: {
                allow: [{ field: 'path', regex: `^machine://${MACHINE}/` }],
                reject: [
                  {
                    field: 'path',
                    regex: `^machine://${MACHINE}/private/`,
                  },
                ],
              },
            },
          },
        },
        productUserAgent: 'llame/test',
      })
      .overrideProvider(MachineConnector)
      .useValue(
        new MachineConnector({
          machines: MACHINES,
          hubVersion: 'llame/test',
          bindIdentity: () => Promise.resolve('match'),
          transportFactory: peer.factory,
          idleCloseMs: 1000,
        }),
      )
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.listen(0);
    const server: unknown = app.getHttpServer();

    if (!(server instanceof Server)) throw new Error('Expected HTTP server');
    http = server;
    tenantDb = app.get(TenantDbService);
    owner = await registerOwner();
    foreignOwner = await registerOwner();
    owned = await seed(owner.id, LINKED);
    foreign = await seed(foreignOwner.id, DISCOVERED);
  });

  afterAll(async () => {
    await app?.close();
  });

  afterEach(() => {
    mode = 'normal';
  });

  it('requires authentication before contacting the Machine', async () => {
    const before = daemonRequests();

    await request(http)
      .get(`/api/v1/checkouts/${owned.main}/worktrees`)
      .expect(401);
    expect(daemonRequests()).toStrictEqual(before);
  });

  it('refuses foreign checkout IDs before contacting the Machine', async () => {
    const before = daemonRequests();
    await request(http)
      .get(`/api/v1/checkouts/${foreign.main}/worktrees`)
      .set('Cookie', owner.cookie)
      .expect(404);
    expect(daemonRequests()).toStrictEqual(before);
  });

  it('refuses linked checkout IDs before contacting the Machine', async () => {
    const before = daemonRequests();
    await request(http)
      .get(`/api/v1/checkouts/${owned.child}/worktrees`)
      .set('Cookie', owner.cookie)
      .expect(422);
    expect(daemonRequests()).toStrictEqual(before);
  });

  it('uses one listing RPC without joining foreign records or registering discoveries', async () => {
    const beforeStat = daemonRequests().filter(
      (method) => method === 'fs.stat',
    ).length;

    const before = daemonRequests().filter(
      (method) => method === 'git.worktreeList',
    ).length;

    const response = await request(http)
      .get(`/api/v1/checkouts/${owned.main}/worktrees`)
      .set('Cookie', owner.cookie)
      .expect(200);

    const tree = treeSchema.parse(response.body);
    expect(tree.main.checkout.id).toBe(owned.main);
    expect(tree.complete).toBe(true);
    expect(tree.mainRoot).toBe(MAIN);
    expect(tree.entries).toMatchObject([
      {
        kind: 'registered',
        checkout: { id: owned.child },
        observation: { state: 'observed' },
      },
      {
        kind: 'discovered',
        observation: { state: 'observed', path: DISCOVERED },
      },
    ]);
    expect(tree.entries).toHaveLength(2);
    expect(tree.entries[1]).not.toHaveProperty('checkout');
    expect(
      daemonRequests().filter((method) => method === 'git.worktreeList'),
    ).toHaveLength(before + 1);
    expect(daemonRequests()).not.toContain('git.state');
    expect(daemonRequests()).not.toContain('git.inspect');
    expect(
      daemonRequests().filter((method) => method === 'fs.stat'),
    ).toHaveLength(beforeStat + 1);

    const durable = await request(http)
      .get('/api/v1/checkouts')
      .set('Cookie', owner.cookie)
      .expect(200);

    const rows = z.array(z.looseObject({ id: z.guid() })).parse(durable.body);
    expect(rows.map((row) => row.id).sort()).toStrictEqual(
      [owned.main, owned.child].sort(),
    );
  });

  it('filters denied observations at the HTTP boundary', async () => {
    mode = 'denied';

    const response = await request(http)
      .get(`/api/v1/checkouts/${owned.main}/worktrees`)
      .set('Cookie', owner.cookie)
      .expect(200);

    const tree = partialTreeSchema.parse(response.body);
    expect(tree.complete).toBe(false);
    expect(tree.entries).toHaveLength(1);
    const entry = tree.entries[0];

    if (entry === undefined) throw new Error('Expected the denied child row.');
    expect(entry.kind).toBe('registered');
    expect(entry.checkout.id).toBe(owned.child);
    expect(entry.checkout.path).toBe(LINKED);
    expect(entry.observation).toStrictEqual({ state: 'permission_denied' });
    expect(JSON.stringify(response.body)).not.toContain(DENIED_LINKED);
    expect(JSON.stringify(response.body)).not.toContain(DENIED_DISCOVERED);
    expect(JSON.stringify(response.body)).not.toContain(DENIED_HEAD);
    expect(JSON.stringify(response.body)).not.toContain(DENIED_BRANCH);
    expect(JSON.stringify(response.body)).not.toContain(
      DENIED_DISCOVERED_BRANCH,
    );
  });
});
