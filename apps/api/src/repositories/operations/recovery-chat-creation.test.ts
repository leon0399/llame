import { type ChatCreationUseRecord } from './recovery-records';
import { inspectChatCreation } from './recovery-chat-creation';
import { asDouble } from '../../testing/support';

it.each(['/main', '/copy', '/target'])(
  'reconciles the recorded creation location %s',
  async (canonicalPath) => {
    const record = asDouble<ChatCreationUseRecord>({
      use: { canonicalPath, machineName: 'fixture' },
      attempts: [
        {
          decisions: [
            { path: 'machine://fixture/main', decision: { decision: 'allow' } },
            { path: 'machine://fixture/copy', decision: { decision: 'allow' } },
          ],
          worktreeDirectory: 'machine://fixture/target',
        },
      ],
    });

    const inspectWorktreeRemoval = vi.fn().mockResolvedValue({
      status: 'ok',
      directory: 'present',
      registration: 'present',
    });

    const result = await inspectChatCreation(
      {
        executorPath: (_target, path) => path.replace('machine://fixture', ''),
        inspectWorktreeRemoval,
      },
      record,
    );

    expect(result).toEqual({
      status: 'ok',
      directory: 'present',
      registration: 'present',
    });
    expect(inspectWorktreeRemoval).toHaveBeenCalledWith(
      {
        executorId: 'fixture',
        machine: 'fixture',
        path: 'machine://fixture/main',
      },
      'machine://fixture/main',
      'machine://fixture/target',
    );
  },
);
