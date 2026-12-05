import { BUILT_IN_DEFAULTS } from '../../instance-config/stead-config-defaults';
import { asDouble } from '../../testing/support';
import type { Db, TenantRunner } from '../../db/tenant-db.service';
import type {
  ExecuteAttemptInput,
  PreparedAttemptExecution,
} from '../run-execution.service';
import type { AttemptState } from './attempt-state';
import {
  buildToolContext,
  type ToolContextServices,
} from './attempt-tool-context';

describe('buildToolContext owner binding', () => {
  it('opens every tool transaction as the Run owner and exposes no free-id runner', async () => {
    const openedAs: Array<string> = [];

    const tenantDb: TenantRunner = {
      runAs: (userId, fn) => {
        openedAs.push(userId);

        return fn(asDouble<Db>({}));
      },
    };

    const services = asDouble<ToolContextServices>({
      tenantDb,
      instanceConfig: { config: BUILT_IN_DEFAULTS },
      attemptSkillCatalogs: {
        skillCatalogFor: () => undefined,
        entrySkillCatalog: () => Promise.resolve(undefined),
      },
      systemReads: { artifactReadContext: () => ({}) },
    });

    const workspaceRoot = { current: () => undefined };

    const context = buildToolContext(services, {
      attempt: asDouble<ExecuteAttemptInput>({
        attemptId: 'attempt-1',
        nativeDeliverySequence: 1,
        origin: 'owner',
        selector: 'model',
        input: { runId: 'run-1', userId: 'owner-a', chatId: 'chat-1' },
      }),
      execution: asDouble<PreparedAttemptExecution>({
        workspace: {},
        workspaceRoot,
        workspaceMcpListing: {},
        skillSelection: new Set<string>(),
        media: { retainedMedia: [] },
        effectivePermissionMode: 'default',
      }),
      state: asDouble<AttemptState>({}),
    });

    await context.ownerDb.run(() => Promise.resolve('read'));

    expect(openedAs).toEqual(['owner-a']);
    expect(context.userId).toBe('owner-a');
    expect('tenantDb' in context).toBe(false);
  });
});
