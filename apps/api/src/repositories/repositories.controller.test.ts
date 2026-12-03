import { drizzle } from 'drizzle-orm/postgres-js';

import { type Repository } from '../db/schema';
import { TenantDbService, type Db } from '../db/tenant-db.service';
import { notFound } from './registration/failure';
import { RepositoriesController } from './repositories.controller';
import { RepositoriesService } from './registration/repositories.service';

const repository: Repository = {
  id: '0b6f5499-dde4-43cf-89fe-037998a0fe64',
  ownerUserId: 'owner-a',
  displayName: 'stead',
  canonicalRemote: 'github.com/usestead/stead',
  createdAt: new Date('2026-10-24T00:00:00.000Z'),
  updatedAt: new Date('2026-10-24T00:00:00.000Z'),
};

const repositoryWithProjects = {
  repository,
  projects: [
    {
      repositoryId: repository.id,
      projectId: '23be4b7c-f0f1-46c1-8d88-3f3cc9c1f570',
      name: 'API work',
      alias: 'api',
      archivedAt: null,
      // These fields belong to the Project row and must not cross this list
      // projection boundary.
      ownerUserId: 'owner-a',
      description: 'private description',
      instructions: 'private instructions',
    },
  ],
};

// The controller is a mapping layer: it forwards the verified session's user
// plus the route id, and never a body field that names an owner. The delete
// route has no body at all, so the only thing to prove is that the awaited
// service call happens with exactly that pair.
function makeController() {
  const db: Db = drizzle.mock();

  const tenantDb = new TenantDbService({
    transaction: async <T>(callback: (tx: Db) => Promise<T>) => callback(db),
  });

  const service = new RepositoriesService(tenantDb);

  const deleteRepository = vi
    .spyOn(service, 'deleteRepository')
    .mockResolvedValue(undefined);

  return {
    controller: new RepositoriesController(service),
    service,
    deleteRepository,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RepositoriesController', () => {
  it('lists repository links with only the owner-safe project summary', async () => {
    const { controller, service } = makeController();

    const listRepositories = vi
      .spyOn(service, 'listRepositories')
      .mockResolvedValue([repositoryWithProjects]);

    await expect(controller.listRepositories('owner-a')).resolves.toStrictEqual(
      [
        {
          id: repository.id,
          ownerUserId: repository.ownerUserId,
          displayName: repository.displayName,
          canonicalRemote: repository.canonicalRemote,
          createdAt: repository.createdAt,
          updatedAt: repository.updatedAt,
          projects: [
            {
              projectId: '23be4b7c-f0f1-46c1-8d88-3f3cc9c1f570',
              name: 'API work',
              alias: 'api',
              archivedAt: null,
            },
          ],
        },
      ],
    );
    expect(listRepositories).toHaveBeenCalledWith('owner-a');
  });

  it('includes an empty project array for an unlinked repository', async () => {
    const { controller, service } = makeController();
    vi.spyOn(service, 'listRepositories').mockResolvedValue([
      { repository, projects: [] },
    ]);

    await expect(controller.listRepositories('owner-a')).resolves.toMatchObject(
      [{ id: repository.id, projects: [] }],
    );
  });

  it('deletes an owned repository and answers no body', async () => {
    const { controller, deleteRepository } = makeController();

    await expect(
      controller.deleteRepository('owner-a', repository.id),
    ).resolves.toBeUndefined();

    expect(deleteRepository).toHaveBeenCalledWith('owner-a', repository.id);
  });

  it('lets the service failure answer the delete', async () => {
    const { controller, deleteRepository } = makeController();
    const failure = notFound();
    deleteRepository.mockRejectedValue(failure);

    await expect(
      controller.deleteRepository('owner-a', repository.id),
    ).rejects.toBe(failure);
  });
});
