import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { z } from 'zod';

import { CheckoutInventoryService } from '../checkout-inventory.service';
import { CheckoutsController } from '../checkouts.controller';
import { CheckoutsService } from '../checkouts.service';
import { WorktreeRemovalService } from '../worktree-removal.service';
import { registeredEntry } from './checkouts-worktrees.dto';

const PATH = '/api/v1/checkouts/{id}/worktrees';

it('retains a separate copy of every owner Chat association on denied entries', () => {
  const chatIds = ['chat-a', 'chat-b'];

  const entry = registeredEntry(
    {
      id: 'checkout-a',
      ownerUserId: 'owner-a',
      repositoryId: 'repository-a',
      executorId: 'machine-a',
      path: 'machine://machine-a/repository',
      kind: 'worktree',
      parentCheckoutId: 'main-a',
      branch: 'private-branch',
      origin: 'registered',
      worktreeBase: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      chatIds,
      leaseChatId: 'chat-a',
      removalState: null,
    },
    { state: 'permission_denied' },
  );

  expect(entry).toEqual({
    kind: 'registered',
    checkout: {
      id: 'checkout-a',
      repositoryId: 'repository-a',
      executorId: 'machine-a',
      path: 'machine://machine-a/repository',
      kind: 'worktree',
      parentCheckoutId: 'main-a',
      chatIds: ['chat-a', 'chat-b'],
      leaseChatId: 'chat-a',
      removalState: null,
    },
    observation: { state: 'permission_denied' },
  });
  expect(entry.checkout.chatIds).not.toBe(chatIds);
});

interface OpenApiRecord {
  readonly [key: string]: OpenApiValue;
}

type OpenApiValue =
  | string
  | number
  | boolean
  | null
  | OpenApiRecord
  | ReadonlyArray<OpenApiValue>;

const valueSchema: z.ZodType<OpenApiValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(valueSchema),
    z.record(z.string(), valueSchema),
  ]),
);

const recordSchema: z.ZodType<OpenApiRecord> = z.record(
  z.string(),
  valueSchema,
);

const unionSchema = z.object({
  oneOf: z.array(z.object({ $ref: z.string() })),
  discriminator: z.object({
    propertyName: z.string(),
    mapping: z.record(z.string(), z.string()),
  }),
});

function recordOf(value: unknown): OpenApiRecord {
  return recordSchema.parse(value);
}

async function documentOf() {
  const moduleRef = await Test.createTestingModule({
    controllers: [CheckoutsController],
    providers: [
      { provide: CheckoutsService, useValue: {} },
      { provide: WorktreeRemovalService, useValue: {} },
      { provide: CheckoutInventoryService, useValue: {} },
    ],
  }).compile();

  const app = moduleRef.createNestApplication();

  await app.init();

  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder().build(),
  );

  await app.close();

  return document;
}

describe('checkout worktree OpenAPI contract', () => {
  it('publishes explicit kind and observation discriminator mappings', async () => {
    const document = await documentOf();

    const schemas = recordOf(document.components?.schemas);
    const path = recordOf(recordOf(document.paths)[PATH]);
    const operation = recordOf(path.get);
    const response = recordOf(recordOf(operation.responses)['200']);
    const content = recordOf(response.content);
    const treeRef = recordOf(content['application/json']).schema;

    expect(treeRef).toEqual({
      $ref: '#/components/schemas/CheckoutWorktreeTreeResponse',
    });

    const tree = recordOf(schemas.CheckoutWorktreeTreeResponse);
    const entries = recordOf(recordOf(tree.properties).entries);
    const entriesDiscriminator = recordOf(entries.items).discriminator;

    expect(entriesDiscriminator).toEqual({
      propertyName: 'kind',
      mapping: {
        registered:
          '#/components/schemas/RegisteredCheckoutWorktreeEntryResponse',
        discovered:
          '#/components/schemas/DiscoveredCheckoutWorktreeEntryResponse',
      },
    });

    const registered = recordOf(
      schemas.RegisteredCheckoutWorktreeEntryResponse,
    );

    const registeredObservation = recordOf(
      recordOf(registered.properties).observation,
    );

    expect(registeredObservation?.discriminator).toEqual({
      propertyName: 'state',
      mapping: {
        observed: '#/components/schemas/CheckoutWorktreeObservedResponse',
        directory_missing:
          '#/components/schemas/CheckoutWorktreeDirectoryMissingResponse',
        permission_denied:
          '#/components/schemas/CheckoutWorktreePermissionDeniedResponse',
        git_registration_missing:
          '#/components/schemas/CheckoutWorktreeRegistrationMissingResponse',
        unknown: '#/components/schemas/CheckoutWorktreeUnknownResponse',
      },
    });

    const discovered = recordOf(
      schemas.DiscoveredCheckoutWorktreeEntryResponse,
    );

    expect(
      recordOf(recordOf(discovered.properties).observation).discriminator,
    ).toEqual({
      propertyName: 'state',
      mapping: {
        observed: '#/components/schemas/CheckoutWorktreeObservedResponse',
        directory_missing:
          '#/components/schemas/CheckoutWorktreeDirectoryMissingResponse',
        unknown:
          '#/components/schemas/CheckoutWorktreeDiscoveredUnknownResponse',
      },
    });
  });

  it('keeps every discriminator mapping target in its oneOf union', async () => {
    const document = await documentOf();
    const schemas = recordOf(document.components?.schemas);
    const tree = recordOf(schemas.CheckoutWorktreeTreeResponse);
    const entries = recordOf(recordOf(tree.properties).entries);

    const registered = recordOf(
      schemas.RegisteredCheckoutWorktreeEntryResponse,
    );

    const discovered = recordOf(
      schemas.DiscoveredCheckoutWorktreeEntryResponse,
    );

    for (const value of [
      recordOf(entries.items),
      recordOf(recordOf(registered.properties).observation),
      recordOf(recordOf(discovered.properties).observation),
    ]) {
      const union = unionSchema.parse(value);

      expect(union.oneOf.map(({ $ref }) => $ref).sort()).toStrictEqual(
        Object.values(union.discriminator.mapping).sort(),
      );
    }
  });

  it('requires path evidence on discovered unknown entries', async () => {
    const document = await documentOf();
    const schemas = recordOf(document.components?.schemas);
    const schema = recordOf(schemas.CheckoutWorktreeDiscoveredUnknownResponse);

    expect(schema.required).toEqual(
      expect.arrayContaining([
        'state',
        'path',
        'locked',
        'prunable',
        'pathState',
      ]),
    );
    expect(recordOf(schema.properties).pathState).toEqual({
      type: 'string',
      enum: ['unknown'],
    });
  });
});
