/**
 * Owner-scoped repository list associations against the real datastore.
 *
 * Each owner gets repositories with the same canonical remote, but only their
 * own Project links may appear in the list. The response schema is strict so a
 * Project owner id or content field cannot accidentally cross this projection.
 */

import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { IncomingMessage, Server, ServerResponse } from 'node:http';
import postgres, { type Sql } from 'postgres';
import request from 'supertest';
import { z } from 'zod';

import { projectRepositories, projects, repositories } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { CanonicalSearchCoverageService } from '../search/canonical-search-activation.service';
import { RepositoriesRepository } from './repositories.repository';
import { cookieOf, expectRegisteredUserId } from '../testing/support';

type HttpServer = Server<typeof IncomingMessage, typeof ServerResponse>;

function isHttpServer(value: unknown): value is HttpServer {
  return value instanceof Server;
}

const projectSummarySchema = z.strictObject({
  projectId: z.guid(),
  name: z.string(),
  alias: z.string(),
  archivedAt: z.union([z.string().datetime(), z.null()]),
});

const repositorySchema = z.strictObject({
  id: z.guid(),
  ownerUserId: z.string(),
  displayName: z.string(),
  canonicalRemote: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  projects: z.array(projectSummarySchema),
});

type RegisteredUser = {
  readonly id: string;
  readonly cookie: string;
};

type Fixture = {
  readonly id: string;
};

describe('GET /api/v1/repositories project associations', () => {
  let app: INestApplication;
  let http: HttpServer;
  let tenantDb: TenantDbService;
  let cleanupSql: Sql | undefined;
  const fixtureUserIds: Array<string> = [];

  async function register(label: string): Promise<RegisteredUser> {
    const response = await request(http)
      .post('/auth/v1/register')
      .send({
        email: `repository-projects-${label}-${crypto.randomUUID()}@test.com`,
        password: 'password123',
        name: `Repository projects ${label}`,
      });

    const body: unknown = response.body;
    expectRegisteredUserId(body);

    return { id: body.user.id, cookie: cookieOf(response) };
  }

  async function seedRepository(
    ownerUserId: string,
    displayName: string,
    canonicalRemote: string,
  ): Promise<Fixture> {
    return tenantDb.runAs(ownerUserId, async (tx) => {
      const [row] = await tx
        .insert(repositories)
        .values({ ownerUserId, displayName, canonicalRemote })
        .returning({ id: repositories.id });

      if (row === undefined)
        throw new Error('repository fixture was not inserted');

      return row;
    });
  }

  async function seedProject(
    ownerUserId: string,
    name: string,
    archivedAt: Date | null,
  ): Promise<Fixture> {
    return tenantDb.runAs(ownerUserId, async (tx) => {
      const [row] = await tx
        .insert(projects)
        .values({ ownerUserId, name, archivedAt })
        .returning({ id: projects.id });

      if (row === undefined)
        throw new Error('project fixture was not inserted');

      return row;
    });
  }

  async function seedLink(input: {
    readonly ownerUserId: string;
    readonly projectId: string;
    readonly repositoryId: string;
    readonly alias: string;
  }): Promise<void> {
    await tenantDb.runAs(input.ownerUserId, (tx) =>
      tx.insert(projectRepositories).values({
        ownerUserId: input.ownerUserId,
        projectId: input.projectId,
        repositoryId: input.repositoryId,
        alias: input.alias,
      }),
    );
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CanonicalSearchCoverageService)
      .useValue({ assertReady: () => Promise.resolve() })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.listen(0);

    const server: unknown = app.getHttpServer();

    if (!isHttpServer(server)) {
      throw new Error('Expected Nest to expose a Node HTTP server');
    }

    http = server;
    tenantDb = app.get(TenantDbService);

    const databaseUrl = process.env['TEST_DATABASE_URL'];

    if (databaseUrl !== undefined) {
      cleanupSql = postgres(databaseUrl, {
        ssl: /sslmode=require/.test(databaseUrl) ? 'require' : false,
        max: 1,
      });
    }
  });

  afterAll(async () => {
    await app?.close();

    if (cleanupSql === undefined) return;

    try {
      for (const userId of fixtureUserIds) {
        await cleanupSql`DELETE FROM users WHERE id = ${userId}`;
      }
    } finally {
      await cleanupSql.end();
    }
  });

  it("returns only each owner's links, including repositories with no links", async () => {
    const ownerA = await register('a');
    fixtureUserIds.push(ownerA.id);

    const ownerB = await register('b');
    fixtureUserIds.push(ownerB.id);

    const canonicalRemote = `github.com/example/shared-${crypto.randomUUID()}`;

    const repositoryA = await seedRepository(
      ownerA.id,
      'owner-a-linked',
      canonicalRemote,
    );

    const repositoryAWithoutProject = await seedRepository(
      ownerA.id,
      'owner-a-unlinked',
      `github.com/example/a-${crypto.randomUUID()}`,
    );

    const repositoryB = await seedRepository(
      ownerB.id,
      'owner-b-linked',
      canonicalRemote,
    );

    const projectA = await seedProject(ownerA.id, 'Owner A Project', null);

    const projectB = await seedProject(
      ownerB.id,
      'Owner B Project',
      new Date('2026-11-29T00:00:00.000Z'),
    );

    await seedLink({
      ownerUserId: ownerA.id,
      projectId: projectA.id,
      repositoryId: repositoryA.id,
      alias: 'A shared remote',
    });

    await seedLink({
      ownerUserId: ownerB.id,
      projectId: projectB.id,
      repositoryId: repositoryB.id,
      alias: 'B shared remote',
    });

    const foreignAssociations = await tenantDb.runAs(ownerA.id, (tx) =>
      new RepositoriesRepository(tx).listRepositoryProjects(ownerA.id, [
        repositoryB.id,
      ]),
    );

    expect(foreignAssociations).toStrictEqual([]);

    const forgedOwnerAssociations = await tenantDb.runAs(ownerA.id, (tx) =>
      new RepositoriesRepository(tx).listRepositoryProjects(ownerB.id, [
        repositoryB.id,
      ]),
    );

    expect(forgedOwnerAssociations).toStrictEqual([]);

    const responseA = await request(http)
      .get('/api/v1/repositories')
      .set('Cookie', ownerA.cookie)
      .expect(200);

    const responseB = await request(http)
      .get('/api/v1/repositories')
      .set('Cookie', ownerB.cookie)
      .expect(200);

    const repositoriesA = z.array(repositorySchema).parse(responseA.body);
    const repositoriesB = z.array(repositorySchema).parse(responseB.body);
    const linkedA = repositoriesA.find((row) => row.id === repositoryA.id);

    const unlinkedA = repositoriesA.find(
      (row) => row.id === repositoryAWithoutProject.id,
    );

    const linkedB = repositoriesB.find((row) => row.id === repositoryB.id);

    expect(linkedA?.projects).toStrictEqual([
      {
        projectId: projectA.id,
        name: 'Owner A Project',
        alias: 'A shared remote',
        archivedAt: null,
      },
    ]);
    expect(unlinkedA?.projects).toStrictEqual([]);
    expect(linkedB?.projects).toStrictEqual([
      {
        projectId: projectB.id,
        name: 'Owner B Project',
        alias: 'B shared remote',
        archivedAt: '2026-11-29T00:00:00.000Z',
      },
    ]);
    expect(repositoriesA.map((row) => row.displayName)).not.toContain(
      'owner-b-linked',
    );
    expect(repositoriesB.map((row) => row.displayName)).not.toContain(
      'owner-a-linked',
    );
  });
});
