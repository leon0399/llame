import { drizzle } from 'drizzle-orm/postgres-js';

import { type Chat } from '../db/schema';
import { asDouble } from '../testing/support';
import { ExecutionPathAdmissionService } from '../execution-paths/execution-path-admission.service';
import {
  admitPendingRoot,
  beginPendingRootAdmission,
} from './run-root-admission';

const chat = asDouble<Chat>({
  workspaceRoot: 'machine://fixture/workspace',
  workspaceExecutorId: 'fixture',
});

it('persists a queued root through the existing Run transaction before RPC admission', async () => {
  const db = drizzle.mock();
  const beginPendingInTransaction = vi.fn().mockResolvedValue({ id: 'use-1' });
  const admitExistingPending = vi.fn().mockResolvedValue(undefined);

  const service = asDouble<ExecutionPathAdmissionService>({
    beginPendingInTransaction,
    admitExistingPending,
  });

  const pending = await beginPendingRootAdmission(service, {
    tx: db,
    userId: 'owner-1',
    chatId: 'chat-1',
    runId: 'run-1',
    chat,
  });

  expect(beginPendingInTransaction).toHaveBeenCalledWith(
    db,
    expect.objectContaining({
      runId: 'run-1',
      source: { kind: 'run_root' },
      machineName: 'fixture',
      canonicalPath: 'machine://fixture/workspace',
      fileOperation: false,
    }),
  );
  expect(pending).toMatchObject({ useId: 'use-1' });

  await admitPendingRoot(service, pending);
  expect(admitExistingPending).toHaveBeenCalledWith(pending);
});

it('fails closed when the Chat has no bound Machine root', async () => {
  const beginPendingInTransaction = vi.fn();

  const service = asDouble<ExecutionPathAdmissionService>({
    beginPendingInTransaction,
  });

  await expect(
    beginPendingRootAdmission(service, {
      tx: drizzle.mock(),
      userId: 'owner-1',
      chatId: 'chat-1',
      runId: 'run-1',
      chat: asDouble<Chat>({
        workspaceRoot: null,
        workspaceExecutorId: null,
      }),
    }),
  ).resolves.toBeUndefined();
  expect(beginPendingInTransaction).not.toHaveBeenCalled();
});
