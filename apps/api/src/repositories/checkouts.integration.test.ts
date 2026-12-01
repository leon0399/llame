/**
 * HTTP-boundary tests for /api/v1/checkouts and /api/v1/repositories.
 *
 * Runs against real Postgres (integration project) and real git repositories in
 * throwaway directories, so registration exercises the same argv, environment,
 * and inspection the hub runs in production. Each permission scenario boots its
 * own application graph, because `tools.allowed` and `tools.permissions` are
 * read once at boot.
 *
 * Covers openspec `repositories` — "A main checkout can carry a worktree base
 * directory", "Checkout lists report the lease chat and every bound chat",
 * "Checkout registration inspects the path on its executor", "Registration and
 * removal need a configured executor", "Registration and removal obey the host
 * access policy", "Registration and removal map failures to typed statuses",
 * and "Worktree checkouts are children of a main checkout".
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { type INestApplication } from '@nestjs/common';
import { type GitInspectResult } from '@workspace/machine-protocol';
import { Test } from '@nestjs/testing';
import { GIT_METHODS } from '@workspace/machine-protocol';
import postgres, { type Sql } from 'postgres';
import request from 'supertest';
import { z } from 'zod';

import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { type LlameConfig } from '../instance-config/llame-config';
import { BUILT_IN_DEFAULTS } from '../instance-config/llame-config-defaults';
import { InstanceConfigService } from '../instance-config/instance-config.service';
import { MachineConnector } from '../machines/machine-connector.service';
import { formatMachineLocator } from '../machines/machine-locator';
import {
  createProtocolPeer,
  type PeerCall,
  wireJson,
} from '../testing/machine-protocol-peer';
import { startLocalDaemon, type LocalDaemon } from '../testing/local-daemon';
import { DEFAULT_LOCAL_MACHINE_NAME } from '../testing/local-machine';
import { CanonicalSearchCoverageService } from '../search/canonical-search-activation.service';
import { cookieOf, expectRegisteredUserId } from '../testing/support';
import { type PermissionGroup } from '../tools/permissions/types';

vi.setConfig({ testTimeout: 60_000 });

// A lease records the HEAD that `git.worktreeAdd` reports, so every seeded
// lease carries one; the column has no default.
const LEASE_BASE_COMMIT = '0123456789abcdef0123456789abcdef01234567';

// A git hook exports GIT_DIR and friends; clear them so the test's own git
// commands cannot be redirected at this checkout.
for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'])
  .toString()
  .split('\n')) {
  if (name !== '') delete process.env[name];
}

const created: Array<string> = [];

function tempDirectory(prefix = 'checkout-api-'): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  created.push(directory);

  return directory;
}

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  });
}

function repository(options: { readonly remote?: string } = {}): string {
  const directory = tempDirectory();
  mkdirSync(directory, { recursive: true });
  runGit(directory, ['init', '--quiet', '--initial-branch=main', '.']);
  runGit(directory, ['config', 'user.name', 'llame tests']);
  runGit(directory, ['config', 'user.email', 'llame@test.invalid']);
  runGit(directory, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(directory, 'README.md'), 'readme\n');
  runGit(directory, ['add', 'README.md']);
  runGit(directory, ['commit', '--quiet', '--message', 'first']);

  if (options.remote !== undefined) {
    runGit(directory, ['remote', 'add', 'origin', options.remote]);
  }

  return directory;
}

function linkedWorktree(main: string, branch: string): string {
  const target = join(tempDirectory('checkout-worktree-'), branch);
  runGit(main, ['worktree', 'add', '--quiet', '-b', branch, target]);

  return target;
}

function tools(overrides: Partial<LlameConfig['tools']>): LlameConfig['tools'] {
  return { ...BUILT_IN_DEFAULTS.tools, ...overrides };
}

/** The host Machine these fixtures configure: `machines.local` and default. */
const HOST = DEFAULT_LOCAL_MACHINE_NAME;

const MACHINES: NonNullable<LlameConfig['machines']> = {
  local: HOST,
  default: HOST,
  hosts: { [HOST]: {} },
};

/** The canonical locator of one host path, as every result reports it. */
function rootOf(path: string): string {
  return `machine://${HOST}${path}`;
}

// The allow is decided on the canonical locator, which is what a stored
// checkout carries; a bare spelling is only a reject text.
const ALLOW_TMP: PermissionGroup = {
  allow: [{ field: 'path', regex: `^machine://${HOST}/tmp/` }],
};

const idSchema = z.object({ id: z.guid() });

const failureSchema = z.looseObject({
  statusCode: z.number(),
  code: z.string(),
  message: z.string(),
});

const repositorySchema = z.looseObject({
  id: z.guid(),
  displayName: z.string(),
  canonicalRemote: z.string().nullable(),
});

const checkoutSchema = z.looseObject({
  id: z.guid(),
  repositoryId: z.guid(),
  executorId: z.string(),
  path: z.string(),
  kind: z.enum(['main', 'worktree']),
  parentCheckoutId: z.guid().nullable(),
  branch: z.string().nullable(),
  origin: z.enum(['registered', 'adopted', 'created']),
  worktreeBase: z.string().nullable(),
  chatIds: z.array(z.guid()),
  leaseChatId: z.guid().nullable(),
});

type HttpServer = Server<typeof IncomingMessage, typeof ServerResponse>;

function isHttpServer(value: unknown): value is HttpServer {
  return value instanceof Server;
}

type Harness = {
  readonly app: INestApplication;
  readonly http: HttpServer;
  readonly cookie: string;
  readonly userId: string;
};

type BootOptions = {
  readonly tools: LlameConfig['tools'];
  readonly machines?: LlameConfig['machines'];
  /** Replaces the real daemon with a scripted `git.inspect` answer. */
  readonly inspect?: (path: string) => Promise<GitInspectResult>;
  /** The registered roots a real daemon serves; `tmpdir()` by default. */
  readonly roots?: ReadonlyArray<string>;
  /** The program the real daemon starts; a broken one is `machine_unavailable`. */
  readonly command?: string;
};

type CheckoutBody = {
  readonly path: string;
  readonly repositoryId?: string | null;
  readonly remote?: string | null;
};

const pathParams = z.looseObject({ path: z.string() });

/** The `path` of one `fs.stat` or `git.inspect` request. */
function pathOf(call: PeerCall): string {
  return pathParams.parse(call.params).path;
}

/**
 * A connector whose daemon scripts only `git.inspect` (and answers every
 * `fs.stat` as an existing directory), so a case can drive one inspection
 * outcome through the real wire without a child.
 */
function scriptedConnector(
  machines: NonNullable<LlameConfig['machines']>,
  inspect: (path: string) => Promise<GitInspectResult>,
): MachineConnector {
  const peer = createProtocolPeer({
    roots: [tmpdir()],
    methods: GIT_METHODS,
    answer: (call) => {
      if (call.method === 'fs.stat') {
        const path = pathOf(call);

        return {
          value: { kind: 'directory', isLink: false, realPath: path },
        };
      }

      if (call.method === 'git.inspect')
        return inspect(pathOf(call)).then((value) => ({
          value: wireJson(value),
        }));

      throw new Error(`the peer received an unscripted ${call.method}`);
    },
  });

  return new MachineConnector({
    machines,
    hubVersion: 'llame/test',
    bindIdentity: () => Promise.resolve('match'),
    transportFactory: peer.factory,
    idleCloseMs: 1000,
  });
}

/** The real daemon children these fixtures started, closed with the suite. */
const daemons: Array<LocalDaemon> = [];

async function boot(options: BootOptions): Promise<Harness> {
  const machines = options.machines ?? MACHINES;

  // The host Machine's daemon is the real bundle: registration's canonical
  // probe and inspection run through the same child a running process spawns.
  // A case that scripts one inspection swaps in a peer instead.
  const connector =
    options.inspect === undefined
      ? startedConnector(options)
      : scriptedConnector(machines, options.inspect);

  const builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(CanonicalSearchCoverageService)
    .useValue({ assertReady: () => Promise.resolve() })
    .overrideProvider(InstanceConfigService)
    .useValue({
      config: { ...BUILT_IN_DEFAULTS, machines, tools: options.tools },
      productUserAgent: 'llame/test',
    })
    .overrideProvider(MachineConnector)
    .useValue(connector);

  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.listen(0);
  const server: unknown = app.getHttpServer();

  if (!isHttpServer(server)) {
    throw new Error('Expected Nest to expose a Node HTTP server');
  }

  const http = server;

  const registered = await request(http)
    .post('/auth/v1/register')
    .send({
      email: `checkouts-${crypto.randomUUID()}@test.com`,
      password: 'password123',
      name: 'Checkout owner',
    });

  const body: unknown = registered.body;
  expectRegisteredUserId(body);

  return { app, http, cookie: cookieOf(registered), userId: body.user.id };
}

/** One real daemon child over these roots, remembered for the suite's cleanup. */
function startedConnector(options: BootOptions): MachineConnector {
  const daemon = startLocalDaemon({
    roots: options.roots ?? [tmpdir()],
    ...(options.command !== undefined && { command: options.command }),
  });

  daemons.push(daemon);

  return daemon.connector;
}

function escapeRegex(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

afterAll(() => {
  for (const daemon of daemons.splice(0)) daemon.dispose();

  for (const directory of created) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('/api/v1/checkouts with a permissive local executor', () => {
  let harness: Harness;
  let sql: Sql;
  let clone: string;
  let repositoryId: string;
  let mainCheckoutId: string;
  let worktreePath: string;
  let worktreeCheckoutId: string;

  beforeAll(async () => {
    harness = await boot({
      tools: tools({
        allowed: ['enter_workspace'],
        permissions: { enter_workspace: ALLOW_TMP },
      }),
    });
    sql = postgres(process.env.POSTGRES_URL!, { max: 2 });
    clone = repository({ remote: 'git@github.com:leon0399/llame.git' });
    worktreePath = linkedWorktree(clone, 'feature');
  });

  afterAll(async () => {
    await harness?.app.close();
    await sql?.end();
  });

  const post = (body: CheckoutBody) =>
    request(harness.http)
      .post('/api/v1/checkouts')
      .set('Cookie', harness.cookie)
      .send(body);

  it('registers the clone and adopts its repository from the inspected origin', async () => {
    const response = await post({ path: clone }).expect(201);
    const registered = checkoutSchema.parse(response.body);

    expect(registered).toMatchObject({
      executorId: HOST,
      path: rootOf(clone),
      kind: 'main',
      origin: 'registered',
      branch: 'main',
      parentCheckoutId: null,
      chatIds: [],
      leaseChatId: null,
    });

    const repositories = await request(harness.http)
      .get('/api/v1/repositories')
      .set('Cookie', harness.cookie)
      .expect(200);

    const catalog = z.array(repositorySchema).parse(repositories.body);
    expect(catalog).toHaveLength(1);
    expect(catalog[0]).toMatchObject({
      displayName: 'llame',
      canonicalRemote: 'github.com/leon0399/llame',
    });
    repositoryId = registered.repositoryId;
    mainCheckoutId = registered.id;
  });

  it('answers a repeated registration of one path as a conflict', async () => {
    const response = await post({ path: clone }).expect(409);

    expect(response.body).toMatchObject({ code: 'path_taken' });

    const list = await request(harness.http)
      .get('/api/v1/checkouts')
      .set('Cookie', harness.cookie)
      .expect(200);

    expect(list.body).toHaveLength(1);
  });

  it('records a linked worktree as a worktree row with its main clone as parent', async () => {
    const response = await post({ path: worktreePath }).expect(201);
    const worktree = checkoutSchema.parse(response.body);

    expect(worktree).toMatchObject({
      kind: 'worktree',
      parentCheckoutId: mainCheckoutId,
      repositoryId,
      branch: 'feature',
      origin: 'registered',
    });
    worktreeCheckoutId = worktree.id;
  });

  it('refuses to delete a repository or a main row while worktrees remain', async () => {
    const guarded = repository();

    const guardedMain = checkoutSchema.parse(
      (await post({ path: guarded }).expect(201)).body,
    );

    const childPaths = ['guarded-one', 'guarded-two'].map((branch) =>
      linkedWorktree(guarded, branch),
    );

    const children: Array<z.infer<typeof checkoutSchema>> = [];

    for (const path of childPaths) {
      children.push(
        checkoutSchema.parse((await post({ path }).expect(201)).body),
      );
    }

    const listed = () =>
      request(harness.http)
        .get(`/api/v1/checkouts?repositoryId=${guardedMain.repositoryId}`)
        .set('Cookie', harness.cookie)
        .expect(200);

    const refusedRepository = await request(harness.http)
      .delete(`/api/v1/repositories/${guardedMain.repositoryId}`)
      .set('Cookie', harness.cookie)
      .expect(409);

    expect(failureSchema.parse(refusedRepository.body)).toMatchObject({
      statusCode: 409,
      code: 'worktrees_present',
      message:
        'Worktrees still exist. Remove them with DELETE /api/v1/checkouts/:id/worktree first.',
    });

    const refusedMain = await request(harness.http)
      .delete(`/api/v1/checkouts/${guardedMain.id}`)
      .set('Cookie', harness.cookie)
      .expect(409);

    expect(failureSchema.parse(refusedMain.body)).toMatchObject({
      code: 'worktrees_present',
    });

    // Nothing was cascaded: the main row and both children are still there.
    const survivors = z
      .array(checkoutSchema)
      .parse((await listed()).body)
      .map((row) => row.id)
      .sort();

    expect(survivors).toEqual(
      [guardedMain.id, ...children.map((row) => row.id)].sort(),
    );

    // Removing the children first makes both deletes succeed.
    for (const child of children) {
      await request(harness.http)
        .delete(`/api/v1/checkouts/${child.id}`)
        .set('Cookie', harness.cookie)
        .expect(204);
    }

    await request(harness.http)
      .delete(`/api/v1/checkouts/${guardedMain.id}`)
      .set('Cookie', harness.cookie)
      .expect(204);
    await request(harness.http)
      .delete(`/api/v1/repositories/${guardedMain.repositoryId}`)
      .set('Cookie', harness.cookie)
      .expect(204);
    expect((await listed()).body).toEqual([]);
  });

  it('rejects a declared repository whose origin differs from the inspected one', async () => {
    const other = await request(harness.http)
      .post('/api/v1/repositories')
      .set('Cookie', harness.cookie)
      .send({
        displayName: 'other',
        remote: 'https://github.com/leon0399/other',
      })
      .expect(201);

    const declared = idSchema.parse(other.body);

    const mismatch = await post({
      path: repository({ remote: 'git@github.com:leon0399/llame.git' }),
      repositoryId: declared.id,
    }).expect(422);

    expect(mismatch.body).toMatchObject({ code: 'origin_mismatch' });
  });

  it('registers a remote-less clone under its toplevel name', async () => {
    const bare = repository();
    const response = await post({ path: bare }).expect(201);
    const registered = checkoutSchema.parse(response.body);

    const repositories = await request(harness.http)
      .get('/api/v1/repositories')
      .set('Cookie', harness.cookie)
      .expect(200);

    const adopted = z
      .array(repositorySchema)
      .parse(repositories.body)
      .find((row) => row.id === registered.repositoryId);

    expect(adopted).toMatchObject({
      displayName: join(bare).split('/').at(-1),
      canonicalRemote: null,
    });
  });

  it('joins the repository a declared alias names', async () => {
    const target = await request(harness.http)
      .post('/api/v1/repositories')
      .set('Cookie', harness.cookie)
      .send({
        displayName: 'aliased',
        remote: 'https://github.com/leon0399/llame-alias-new',
      })
      .expect(201);

    const aliased = idSchema.parse(target.body);
    await request(harness.http)
      .post(`/api/v1/repositories/${aliased.id}/aliases`)
      .set('Cookie', harness.cookie)
      .send({ remote: 'https://github.com/leon0399/llame-alias-old' })
      .expect(201);

    const response = await post({
      path: repository({
        remote: 'git@github.com:leon0399/llame-alias-old.git',
      }),
    }).expect(201);

    expect(checkoutSchema.parse(response.body).repositoryId).toBe(aliased.id);
  });

  it('refuses a request that carries two selectors', async () => {
    const response = await post({
      path: repository(),
      repositoryId,
      remote: 'github.com/leon0399/llame',
    }).expect(422);

    expect(failureSchema.parse(response.body).code).toBe('invalid_selector');
  });

  it('refuses a path that holds no repository', async () => {
    const plain = tempDirectory('checkout-plain-');
    const response = await post({ path: plain }).expect(422);

    expect(response.body).toMatchObject({ code: 'not_a_repository' });
  });

  it('refuses a relative path as invalid input', async () => {
    const response = await post({ path: 'srv/app' }).expect(422);

    expect(response.body).toMatchObject({ code: 'invalid_path' });
  });

  it('refuses a path that does not exist as a validation failure, not a 404', async () => {
    const response = await post({
      path: join(tmpdir(), `missing-${crypto.randomUUID()}`),
    }).expect(422);

    expect(response.body).toMatchObject({ code: 'invalid_path' });
  });

  it('refuses a locator that names no configured Machine as executor_unavailable', async () => {
    const response = await post({ path: 'machine://nas/srv/app' }).expect(503);

    expect(response.body).toMatchObject({ code: 'executor_unavailable' });
  });

  it('sets a worktree base on a main row only', async () => {
    const updated = await request(harness.http)
      .patch(`/api/v1/checkouts/${mainCheckoutId}`)
      .set('Cookie', harness.cookie)
      .send({ worktreeBase: '/tmp/llame-trees' })
      .expect(200);

    // The stored value is the canonical locator of the row's Machine.
    expect(updated.body).toMatchObject({
      worktreeBase: rootOf('/tmp/llame-trees'),
    });

    const relative = await request(harness.http)
      .patch(`/api/v1/checkouts/${mainCheckoutId}`)
      .set('Cookie', harness.cookie)
      .send({ worktreeBase: 'trees/llame' })
      .expect(422);

    expect(relative.body).toMatchObject({ code: 'invalid_worktree_base' });

    const otherExecutor = await request(harness.http)
      .patch(`/api/v1/checkouts/${mainCheckoutId}`)
      .set('Cookie', harness.cookie)
      .send({ worktreeBase: 'machine://nas/srv/trees' })
      .expect(422);

    expect(otherExecutor.body).toMatchObject({ code: 'invalid_worktree_base' });

    const worktreeRow = await request(harness.http)
      .patch(`/api/v1/checkouts/${worktreeCheckoutId}`)
      .set('Cookie', harness.cookie)
      .send({ worktreeBase: '/tmp/trees' })
      .expect(422);

    expect(worktreeRow.body).toMatchObject({ code: 'invalid_worktree_base' });
  });

  it('lists the bound chats of a main row and the lease chat of a worktree row', async () => {
    const leased = crypto.randomUUID();
    const sibling = crypto.randomUUID();
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('app.current_user_id', ${harness.userId}, true)`;

      for (const [chatId, root] of [
        [first, rootOf(clone)],
        [second, rootOf(clone)],
        [leased, rootOf(worktreePath)],
        [sibling, rootOf(worktreePath)],
      ] as const) {
        await tx`INSERT INTO chats (id, owner_user_id, title, workspace_root)
                  VALUES (${chatId}, ${harness.userId}, 'bound', ${root})`;
      }

      await tx`INSERT INTO worktree_leases (owner_user_id, chat_id, checkout_id, base_ref, base_commit)
                VALUES (${harness.userId}, ${leased}, ${worktreeCheckoutId}, 'main', ${LEASE_BASE_COMMIT})`;
    });

    const response = await request(harness.http)
      .get(`/api/v1/checkouts?repositoryId=${repositoryId}`)
      .set('Cookie', harness.cookie)
      .expect(200);

    const rows = z.array(checkoutSchema).parse(response.body);
    const main = rows.find((row) => row.id === mainCheckoutId);
    const worktree = rows.find((row) => row.id === worktreeCheckoutId);
    // Two chats written in one transaction share `now()`, so the row order
    // falls back to id; the set is what the contract promises.
    expect([...(main?.chatIds ?? [])].sort()).toEqual([first, second].sort());
    expect(main?.leaseChatId).toBeNull();
    expect([...(worktree?.chatIds ?? [])].sort()).toEqual(
      [leased, sibling].sort(),
    );
    expect(worktree?.leaseChatId).toBe(leased);
  });

  it('answers 404 for a foreign repository, checkout, or selector', async () => {
    const foreign = await boot({
      tools: tools({
        allowed: ['enter_workspace'],
        permissions: { enter_workspace: ALLOW_TMP },
      }),
    });

    try {
      const foreignCookie = foreign.cookie;

      const read = await request(foreign.http)
        .patch(`/api/v1/repositories/${repositoryId}`)
        .set('Cookie', foreignCookie)
        .send({ displayName: 'hijacked' })
        .expect(404);

      expect(read.body).toMatchObject({ code: 'not_found' });
      await request(foreign.http)
        .delete(`/api/v1/repositories/${repositoryId}`)
        .set('Cookie', foreignCookie)
        .expect(404);
      await request(foreign.http)
        .patch(`/api/v1/checkouts/${mainCheckoutId}`)
        .set('Cookie', foreignCookie)
        .send({ worktreeBase: '/tmp/trees' })
        .expect(404);
      await request(foreign.http)
        .delete(`/api/v1/checkouts/${mainCheckoutId}`)
        .set('Cookie', foreignCookie)
        .expect(404);

      const selector = await request(foreign.http)
        .post('/api/v1/checkouts')
        .set('Cookie', foreignCookie)
        .send({ path: repository(), repositoryId })
        .expect(404);

      expect(selector.body).toMatchObject({ code: 'not_found' });

      // The owner's rows are untouched by any of it.
      const mine = await request(harness.http)
        .get('/api/v1/checkouts')
        .set('Cookie', harness.cookie)
        .expect(200);

      expect(
        z.array(checkoutSchema).parse(mine.body).length,
      ).toBeGreaterThanOrEqual(3);
    } finally {
      await foreign.app.close();
    }
  });

  it('deletes a checkout row without touching its directory', async () => {
    const beyond = await request(harness.http)
      .post('/api/v1/repositories')
      .set('Cookie', harness.cookie)
      .send({ displayName: 'scratch' })
      .expect(201);

    const scratch = repository();
    const scratchRepository = idSchema.parse(beyond.body);

    const created2 = checkoutSchema.parse(
      (
        await post({
          path: scratch,
          repositoryId: scratchRepository.id,
        }).expect(201)
      ).body,
    );

    await request(harness.http)
      .delete(`/api/v1/checkouts/${created2.id}`)
      .set('Cookie', harness.cookie)
      .expect(204);

    expect(existsSync(scratch)).toBe(true);

    const list = await request(harness.http)
      .get(`/api/v1/checkouts?repositoryId=${scratchRepository.id}`)
      .set('Cookie', harness.cookie)
      .expect(200);

    expect(list.body).toEqual([]);
  });

  it('requires a strict force query and keeps the attached branch after dirty removal', async () => {
    const mainPath = repository();
    await post({ path: mainPath }).expect(201);
    const linked = linkedWorktree(mainPath, 'force-removal');

    const registered = checkoutSchema.parse(
      (await post({ path: linked }).expect(201)).body,
    );

    writeFileSync(join(linked, 'README.md'), 'dirty fixture\n');
    writeFileSync(join(linked, 'untracked.txt'), 'discard fixture\n');
    const route = `/api/v1/checkouts/${registered.id}/worktree`;

    const bodyOnly = await request(harness.http)
      .delete(route)
      .set('Cookie', harness.cookie)
      .send({ force: true })
      .expect(409);

    expect(bodyOnly.body).toMatchObject({ code: 'worktree_not_clean' });
    expect(existsSync(join(linked, 'untracked.txt'))).toBe(true);

    for (const query of ['force=garbage', 'force=true&force=false']) {
      const invalid = await request(harness.http)
        .delete(`${route}?${query}`)
        .set('Cookie', harness.cookie)
        .expect(422);

      expect(invalid.body).toMatchObject({ code: 'invalid_force' });
    }

    const ordinary = await request(harness.http)
      .delete(`${route}?force=false`)
      .set('Cookie', harness.cookie)
      .expect(409);

    expect(ordinary.body).toMatchObject({ code: 'worktree_not_clean' });
    await request(harness.http)
      .delete(`${route}?force=true`)
      .set('Cookie', harness.cookie)
      .expect(204);
    expect(existsSync(linked)).toBe(false);
    expect(
      runGit(mainPath, ['show-ref', '--verify', 'refs/heads/force-removal']),
    ).not.toBe('');

    const rows = await request(harness.http)
      .get(`/api/v1/checkouts?repositoryId=${registered.repositoryId}`)
      .set('Cookie', harness.cookie)
      .expect(200);

    expect(
      z
        .array(checkoutSchema)
        .parse(rows.body)
        .some((row) => row.id === registered.id),
    ).toBe(false);
  });

  it('force refuses another owners admitted use without revealing its identity', async () => {
    const mainPath = repository();
    await post({ path: mainPath }).expect(201);
    const linked = linkedWorktree(mainPath, 'protected-removal');

    const registered = checkoutSchema.parse(
      (await post({ path: linked }).expect(201)).body,
    );

    writeFileSync(join(linked, 'untracked.txt'), 'keep fixture\n');
    const owner = crypto.randomUUID();
    const chat = crypto.randomUUID();
    const run = crypto.randomUUID();
    const use = crypto.randomUUID();
    const connector = harness.app.get(MachineConnector);
    const session = await connector.executionPathsClient(HOST);

    const response = await session.client.registerExecutionPathUse(
      { useId: use, path: linked, fileOperation: false },
      session.callOptions(),
    );

    if (response.result.case !== 'ack')
      throw new Error('Fixture admission was refused');
    const ack = response.result.value;
    await sql`insert into users (id, name) values (${owner}, 'Protected fixture')`;
    await sql.begin(async (tx) => {
      await tx`select set_config('app.current_user_id', ${owner}, true)`;
      await tx`insert into chats (id, owner_user_id) values (${chat}, ${owner})`;
      await tx`insert into runs (id, chat_id, user_id, model_id, selector, status) values (${run}, ${chat}, ${owner}, 'fixture', 'fixture', 'queued')`;
      await tx`insert into execution_path_uses (id, owner_user_id, run_id, kind, machine_name, machine_instance_id, canonical_path, daemon_epoch, evidence_id, state) values (${use}, ${owner}, ${run}, 'run_root', ${HOST}, ${session.instanceId}, ${linked}, ${ack.epoch}, ${ack.evidenceId}, 'admitted')`;
    });

    try {
      const refused = await request(harness.http)
        .delete(`/api/v1/checkouts/${registered.id}/worktree?force=true`)
        .set('Cookie', harness.cookie)
        .expect(409);

      expect(refused.body).toMatchObject({ code: 'worktree_in_use' });

      for (const privateId of [owner, chat, run, use])
        expect(JSON.stringify(refused.body)).not.toContain(privateId);
      expect(existsSync(join(linked, 'untracked.txt'))).toBe(true);
      expect(runGit(mainPath, ['worktree', 'list', '--porcelain'])).toContain(
        linked,
      );
    } finally {
      await sql.begin(async (tx) => {
        await tx`select set_config('app.current_user_id', ${owner}, true)`;
        await tx`update execution_path_uses set state = 'settled', settled_at = now() where id = ${use}`;
      });
      await session.client.releaseExecutionPathUse(
        { ack },
        session.callOptions(),
      );
    }
  });

  it('stores a subdirectory of a clone as the clone root, once', async () => {
    const parent = repository();
    const subdirectory = join(parent, 'apps', 'web');
    mkdirSync(subdirectory, { recursive: true });

    const registered = checkoutSchema.parse(
      (await post({ path: subdirectory }).expect(201)).body,
    );

    expect(registered).toMatchObject({
      path: rootOf(parent),
      kind: 'main',
      branch: 'main',
    });

    const repeated = await post({ path: parent }).expect(409);
    expect(repeated.body).toMatchObject({ code: 'path_taken' });
  });

  it('keeps a remote-less worktree under the repository of its main row', async () => {
    const main = repository();

    const mainRow = checkoutSchema.parse(
      (await post({ path: main }).expect(201)).body,
    );

    const worktree = linkedWorktree(main, 'remote-less-feature');

    const registered = checkoutSchema.parse(
      (await post({ path: worktree }).expect(201)).body,
    );

    expect(registered).toMatchObject({
      repositoryId: mainRow.repositoryId,
      kind: 'worktree',
      parentCheckoutId: mainRow.id,
      branch: 'remote-less-feature',
    });
  });

  it('lists a chat already bound to a path in the registration response', async () => {
    const clone = repository();
    const chatId = crypto.randomUUID();
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('app.current_user_id', ${harness.userId}, true)`;
      await tx`INSERT INTO chats (id, owner_user_id, title, workspace_root)
                VALUES (${chatId}, ${harness.userId}, 'pre-bound', ${rootOf(clone)})`;
    });

    const registered = checkoutSchema.parse(
      (await post({ path: clone }).expect(201)).body,
    );

    expect(registered.chatIds).toEqual([chatId]);
  });

  it('adopts one repository for two clones of one remote registered at once', async () => {
    const slug = `concurrent-${crypto.randomUUID()}`;
    const remote = `https://github.com/leon0399/${slug}`;
    const first = repository({ remote });
    const second = repository({ remote });

    const [a, b] = await Promise.all([
      post({ path: first }),
      post({ path: second }),
    ]);

    expect([a.status, b.status]).toEqual([201, 201]);
    const firstRow = checkoutSchema.parse(a.body);
    const secondRow = checkoutSchema.parse(b.body);
    expect(firstRow.repositoryId).toBe(secondRow.repositoryId);

    const catalog = z
      .array(repositorySchema)
      .parse(
        (
          await request(harness.http)
            .get('/api/v1/repositories')
            .set('Cookie', harness.cookie)
            .expect(200)
        ).body,
      );

    expect(
      catalog.filter(
        (row) => row.canonicalRemote === `github.com/leon0399/${slug}`,
      ),
    ).toHaveLength(1);
  });

  it('records one parent row for two worktrees registered at once', async () => {
    const remote = `https://github.com/leon0399/race-${crypto.randomUUID()}`;
    const main = repository({ remote });
    const first = linkedWorktree(main, 'race-a');
    const second = linkedWorktree(main, 'race-b');

    const [a, b] = await Promise.all([
      post({ path: first }),
      post({ path: second }),
    ]);

    expect([a.status, b.status]).toEqual([201, 201]);
    const firstRow = checkoutSchema.parse(a.body);
    const secondRow = checkoutSchema.parse(b.body);
    expect(firstRow.parentCheckoutId).toBe(secondRow.parentCheckoutId);
    expect(firstRow.repositoryId).toBe(secondRow.repositoryId);

    const rows = z
      .array(checkoutSchema)
      .parse(
        (
          await request(harness.http)
            .get(`/api/v1/checkouts?repositoryId=${firstRow.repositoryId}`)
            .set('Cookie', harness.cookie)
            .expect(200)
        ).body,
      );

    expect(rows.filter((row) => row.kind === 'main')).toHaveLength(1);
  });

  it('refuses the second of two concurrent registrations of one path', async () => {
    const clone = repository();

    const responses = await Promise.all([
      post({ path: clone }),
      post({ path: clone }),
    ]);

    const statuses = responses
      .map((response) => response.status)
      .sort((a, b) => a - b);

    expect(statuses).toEqual([201, 409]);

    const created = checkoutSchema.parse(
      responses.find((response) => response.status === 201)?.body,
    );

    const rows = z
      .array(checkoutSchema)
      .parse(
        (
          await request(harness.http)
            .get(`/api/v1/checkouts?repositoryId=${created.repositoryId}`)
            .set('Cookie', harness.cookie)
            .expect(200)
        ).body,
      );

    expect(rows).toHaveLength(1);
  });
  it('observes external ref changes after expiry without rewriting registration', async () => {
    const original = repository();
    const inventoryParent = tempDirectory('checkout:inventory-');
    const inventoryClone = join(inventoryParent, String.raw`repo#%?\:1`);
    renameSync(original, inventoryClone);
    const locator = formatMachineLocator(HOST, inventoryClone);

    if (locator === undefined)
      throw new Error('Invalid inventory fixture locator');

    const registered = checkoutSchema.parse(
      (await post({ path: locator }).expect(201)).body,
    );

    expect(registered.path).toBe(locator);

    const commit = runGit(inventoryClone, ['rev-parse', 'HEAD']).trim();

    const snapshotSchema = z.object({
      mainRoot: z.literal(locator),
      main: z.object({
        observation: z.object({
          state: z.literal('observed'),
          path: z.literal(locator),
          branch: z.string().nullable(),
          head: z.string().nullable(),
        }),
      }),
    });

    const observe = async () => {
      const response = await request(harness.http)
        .get(`/api/v1/checkouts/${registered.id}/worktrees`)
        .set('Cookie', harness.cookie)
        .expect(200);

      return snapshotSchema.parse(response.body).main.observation;
    };

    expect(await observe()).toMatchObject({ branch: 'main', head: commit });
    runGit(inventoryClone, ['checkout', '--quiet', '-b', 'inventory-observed']);
    await delay(5100);
    expect(await observe()).toMatchObject({
      branch: 'inventory-observed',
      head: commit,
    });

    runGit(inventoryClone, ['checkout', '--quiet', '--detach', 'HEAD']);
    await delay(5100);
    expect(await observe()).toMatchObject({ branch: null, head: commit });

    runGit(inventoryClone, [
      'switch',
      '--quiet',
      '--orphan',
      'inventory-unborn',
    ]);
    await delay(5100);
    expect(await observe()).toMatchObject({
      branch: 'inventory-unborn',
      head: null,
    });

    const durable = await request(harness.http)
      .get(`/api/v1/checkouts?repositoryId=${registered.repositoryId}`)
      .set('Cookie', harness.cookie)
      .expect(200);

    expect(z.array(checkoutSchema).parse(durable.body)).toMatchObject([
      { id: registered.id, branch: 'main' },
    ]);
  });
});

describe('checkout registration gates', () => {
  it('refuses a bare path on a process without machines.default', async () => {
    const inspect = vi.fn();

    const harness = await boot({
      tools: tools({
        allowed: ['enter_workspace'],
        permissions: { enter_workspace: ALLOW_TMP },
      }),
      machines: { hosts: { 'test-host': {} } },
      inspect,
    });

    try {
      const response = await request(harness.http)
        .post('/api/v1/checkouts')
        .set('Cookie', harness.cookie)
        .send({ path: repository() })
        .expect(503);

      expect(response.body).toMatchObject({ code: 'executor_unavailable' });
      expect(inspect).not.toHaveBeenCalled();

      const list = await request(harness.http)
        .get('/api/v1/checkouts')
        .set('Cookie', harness.cookie)
        .expect(200);

      expect(list.body).toEqual([]);
    } finally {
      await harness.app.close();
    }
  });

  it('requires the enter_workspace allowlist entry before any git call', async () => {
    const inspect = vi.fn();

    const harness = await boot({
      tools: tools({
        allowed: [],
        permissions: { enter_workspace: ALLOW_TMP },
      }),
      inspect,
    });

    try {
      const response = await request(harness.http)
        .post('/api/v1/checkouts')
        .set('Cookie', harness.cookie)
        .send({ path: repository() })
        .expect(403);

      expect(response.body).toMatchObject({ code: 'tool_not_allowed' });
      expect(inspect).not.toHaveBeenCalled();
    } finally {
      await harness.app.close();
    }
  });

  // The path does not exist, so a probe would answer 422; the 403 proves the
  // submitted-path decision came first.
  it('decides the submitted path before probing it, and starts no git call', async () => {
    const inspect = vi.fn();

    const harness = await boot({
      tools: tools({
        allowed: ['enter_workspace'],
        permissions: {
          enter_workspace: {
            allow: [{ field: 'path', regex: `^machine://${HOST}/srv/` }],
          },
        },
      }),
      inspect,
    });

    try {
      const response = await request(harness.http)
        .post('/api/v1/checkouts')
        .set('Cookie', harness.cookie)
        .send({ path: join(tmpdir(), `unallowed-${crypto.randomUUID()}`) })
        .expect(403);

      expect(response.body).toMatchObject({ code: 'permission_denied' });
      expect(inspect).not.toHaveBeenCalled();
    } finally {
      await harness.app.close();
    }
  });

  it('refuses a rejected main clone behind an allowed subdirectory', async () => {
    const clone = repository();

    const harness = await boot({
      tools: tools({
        allowed: ['enter_workspace'],
        permissions: {
          enter_workspace: {
            allow: [
              {
                field: 'path',
                regex: `^${escapeRegex(rootOf(clone))}/`,
              },
            ],
            reject: [
              { field: 'path', regex: `^${escapeRegex(rootOf(clone))}$` },
            ],
          },
        },
      }),
    });

    try {
      const subdirectory = join(clone, 'nested');
      mkdirSync(subdirectory);

      const response = await request(harness.http)
        .post('/api/v1/checkouts')
        .set('Cookie', harness.cookie)
        .send({ path: subdirectory })
        .expect(403);

      expect(response.body).toMatchObject({ code: 'permission_denied' });
    } finally {
      await harness.app.close();
    }
  });

  it('refuses a rejected main clone behind an allowed linked worktree', async () => {
    const main = repository();
    const worktree = linkedWorktree(main, 'allowed');

    const harness = await boot({
      tools: tools({
        allowed: ['enter_workspace'],
        permissions: {
          enter_workspace: {
            allow: [
              { field: 'path', regex: `^${escapeRegex(rootOf(worktree))}$` },
            ],
            reject: [
              { field: 'path', regex: `^${escapeRegex(rootOf(main))}$` },
            ],
          },
        },
      }),
    });

    try {
      const response = await request(harness.http)
        .post('/api/v1/checkouts')
        .set('Cookie', harness.cookie)
        .send({ path: worktree })
        .expect(403);

      expect(response.body).toMatchObject({ code: 'permission_denied' });
    } finally {
      await harness.app.close();
    }
  });

  it('maps a git timeout and a git failure to 502', async () => {
    const timedOut = await boot({
      tools: tools({
        allowed: ['enter_workspace'],
        permissions: { enter_workspace: ALLOW_TMP },
      }),
      inspect: () =>
        Promise.resolve({
          status: 'error',
          type: 'timed_out',
          stderr: 'git did not finish',
        }),
    });

    const failed = await boot({
      tools: tools({
        allowed: ['enter_workspace'],
        permissions: { enter_workspace: ALLOW_TMP },
      }),
      inspect: () =>
        Promise.resolve({
          status: 'error',
          type: 'git_failed',
          stderr: 'fatal: bad object HEAD',
        }),
    });

    try {
      const path = repository();

      const timeout = await request(timedOut.http)
        .post('/api/v1/checkouts')
        .set('Cookie', timedOut.cookie)
        .send({ path })
        .expect(502);

      expect(timeout.body).toMatchObject({ code: 'git_failed' });

      const failure = await request(failed.http)
        .post('/api/v1/checkouts')
        .set('Cookie', failed.cookie)
        .send({ path })
        .expect(502);

      const failureBody = failureSchema.parse(failure.body);
      expect(failureBody.code).toBe('git_failed');
      expect(failureBody.message).toContain('fatal: bad object HEAD');

      const list = await request(failed.http)
        .get('/api/v1/checkouts')
        .set('Cookie', failed.cookie)
        .expect(200);

      expect(list.body).toEqual([]);
    } finally {
      await timedOut.app.close();
      await failed.app.close();
    }
  });

  // The host Machine's own daemon enforces its registered roots, so a path
  // outside them is refused by the same `path_not_registered` answer a remote
  // Machine gives, and the route maps it to 403 permission_denied.
  it('refuses a host checkout outside the daemon roots', async () => {
    const roots = tempDirectory('checkout-roots-');

    const harness = await boot({
      tools: tools({
        allowed: ['enter_workspace'],
        permissions: { enter_workspace: ALLOW_TMP },
      }),
      roots: [roots],
    });

    try {
      const outside = repository();

      const response = await request(harness.http)
        .post('/api/v1/checkouts')
        .set('Cookie', harness.cookie)
        .send({ path: outside })
        .expect(403);

      expect(response.body).toMatchObject({ code: 'permission_denied' });

      const list = await request(harness.http)
        .get('/api/v1/checkouts')
        .set('Cookie', harness.cookie)
        .expect(200);

      expect(list.body).toEqual([]);
    } finally {
      await harness.app.close();
    }
  });

  // A host Machine is an ordinary Machine: its daemon must answer, and one
  // that cannot start is `machine_unavailable` at this seam.
  it('answers 503 when the host daemon cannot start', async () => {
    const harness = await boot({
      tools: tools({
        allowed: ['enter_workspace'],
        permissions: { enter_workspace: ALLOW_TMP },
      }),
      command: '/nonexistent/llame-machine',
    });

    try {
      const response = await request(harness.http)
        .post('/api/v1/checkouts')
        .set('Cookie', harness.cookie)
        .send({ path: repository() })
        .expect(503);

      expect(response.body).toMatchObject({ code: 'machine_unavailable' });

      const list = await request(harness.http)
        .get('/api/v1/checkouts')
        .set('Cookie', harness.cookie)
        .expect(200);

      expect(list.body).toEqual([]);
    } finally {
      await harness.app.close();
    }
  });
});
