/**
 * Host instruction files through the host Machine's real daemon (host-as-
 * machine design D8, D12; instruction-files "A Machine-path trigger loads the
 * chain from the containing registered root"): the accepted-turn and entry
 * chains, the file-touch ancestors, and the registered-root stop are walked
 * with `fs.stat`/`fs.list` answers from the built `llame-machine` child, and
 * every page is read through the daemon too. The root registered with the
 * daemon's own `paths add --recursive` bounds each chain.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { PATHS_LIST_METHOD } from '@workspace/machine-protocol';

import { readPathsListResult } from '../machines/machine-results';
import { NativeFilesRepository } from '../runs/native-files-repository';
import { RunEventsRepository } from '../runs/runs-repository';
import { compileToolPermissionMap } from '../tools/permissions/compile-permissions';
import { runTool } from '../tools/runner';

import type { AuthoredContextItemPart } from '../chats/context-item';
import {
  instructionsSeenPaths,
  isInstructionsPayload,
} from '../chats/instructions-item';
import { machineEnvelope } from '../runs/machine-attempt';
import { type InRunToolCall } from '../runs/in-run-context-items';
import {
  daemonReadContext,
  type LocalDaemon,
  withLocalDaemon,
} from '../testing/local-daemon';
import { nativeReadTool, nativeWriteTool } from '../tools/native-files';
import { type ReadPage } from './instruction-files';
import { createInstructionsProducer } from './instructions-producer';
import { createMachineInstructionProbe } from './machine-instruction-scope';

const RUN_ID = '11111111-1111-4111-8111-111111111111';

/** A fresh directory every test creates its tree under, then removes. */
async function temporaryBase(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), 'instructions-host-')));
}

/** One attempt over the running daemon: the production probe and page reader. */
function attemptOf(
  daemon: LocalDaemon,
  seenKeys: ReadonlySet<string> = new Set(),
) {
  const staged: Array<AuthoredContextItemPart> = [];
  const context = daemonReadContext(daemon);

  const readPage: ReadPage = async (selectorPath) =>
    await nativeReadTool.execute(context, { path: selectorPath });

  const producer = createInstructionsProducer().beginAttempt({
    runId: RUN_ID,
    chatId: '22222222-2222-4222-8222-222222222222',
    userId: 'owner',
    seenKeys,
    admitsRead: () => true,
    localMachine: daemon.name,
    defaultMachine: daemon.name,
    machines: {
      probe: createMachineInstructionProbe({
        connector: daemon.connector,
        envelope: machineEnvelope({ runId: RUN_ID, deliverySequence: 1 }),
      }),
      readPage,
    },
  });

  return {
    producer,
    staged,
    async prepare() {
      await producer.prepareStep({
        messages: [],
        stepNumber: 1,
        stage: (part) => {
          staged.push(part);
        },
      });
    },
  };
}

/** The selected locators an item discloses, in block order. */
function blockPaths(part: AuthoredContextItemPart): Array<string> {
  const payload = part.data.payload;

  if (!isInstructionsPayload(payload)) {
    throw new Error('the staged part is not an instructions payload');
  }

  return payload.files.map((file) => file.path);
}

/** One settled `enter_workspace` that bound `root`. */
function entryCall(root: string): InRunToolCall {
  return {
    toolName: 'enter_workspace',
    input: { path: root },
    result: { status: 'success', root, state: 'bound' },
    workspaceRoot: undefined,
  };
}

/** One admitted native `read` of a Machine locator. */
function readCall(path: string, workspaceRoot?: string): InRunToolCall {
  return { toolName: 'read', input: { path }, workspaceRoot };
}

/** Write one file below `root`, creating its parent directories. */
async function writeAt(
  root: string,
  relative: string,
  content: string,
): Promise<void> {
  const target = join(root, ...relative.split('/'));

  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

describe('host instruction files through the daemon', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reads the conventional file, applies write permissions, and refreshes next epoch', async () => {
    const base = await temporaryBase();
    // The filesystem and protocol are real. Only database-backed receipt writes
    // are stubbed: this test must never need a PostgreSQL connection.
    vi.spyOn(NativeFilesRepository.prototype, 'begin').mockResolvedValue(
      undefined,
    );
    vi.spyOn(RunEventsRepository.prototype, 'append').mockResolvedValue({
      runId: RUN_ID,
      sequence: 1,
      eventType: 'native.result',
      payload: null,
      createdAt: new Date(),
    });

    try {
      await withLocalDaemon([base], async (daemon) => {
        const answer = await daemon.connector.request(
          daemon.name,
          PATHS_LIST_METHOD,
          {
            envelope: machineEnvelope({ runId: RUN_ID, deliverySequence: 1 }),
          },
        );

        const paths = readPathsListResult(answer);

        if (
          paths?.instructionFile === undefined ||
          paths.instructionFile === null
        )
          throw new Error('daemon omitted conventional path');
        const path = daemon.locator(paths.instructionFile);
        const sibling = join(dirname(paths.instructionFile), 'private.md');
        await writeFile(sibling, 'private config content');

        const context = daemonReadContext(daemon, {
          runId: RUN_ID,
          nativeDeliverySequence: 1,
          toolCallId: 'create-guidance',
          machineAttemptKey: 'attempt-1',
        });

        const absent = attemptOf(daemon);
        absent.producer.observeToolCall?.(entryCall(daemon.locator(base)));
        await absent.prepare();
        expect(absent.staged).toEqual([]);
        await expect(
          nativeReadTool.execute(context, { path }),
        ).resolves.toMatchObject({ status: 'error', type: 'not_found' });
        await expect(
          nativeReadTool.execute(context, { path: `${path}:raw:L1-2000` }),
        ).resolves.toMatchObject({ status: 'error', type: 'not_found' });
        expect(paths.paths).toContainEqual({
          path: paths.instructionFile,
          recursive: false,
        });
        expect(paths.paths).not.toContainEqual({
          path: dirname(paths.instructionFile),
          recursive: true,
        });
        await expect(
          runTool(
            nativeWriteTool,
            { path, content: 'original environment\n@private.md' },
            context,
            5,
          ),
        ).resolves.toMatchObject({ status: 'success', created: true });

        const raw = await nativeReadTool.execute(context, {
          path: `${path}:raw:L1-2000`,
        });

        if (raw.status === 'error') throw new Error(JSON.stringify(raw));
        expect(raw).toMatchObject({
          status: 'success',
          content: 'original environment\n@private.md\n',
        });
        const first = attemptOf(daemon);
        first.producer.observeToolCall?.(entryCall(daemon.locator(base)));
        await first.prepare();
        const stored = first.staged[0];
        expect(blockPaths(stored)).toEqual([path]);
        expect(stored.data.payload['files']).toEqual([
          { path, canonicalPath: path, truncated: false },
        ]);
        expect(stored.data.text).toContain('original environment');
        expect(stored.data.text).not.toContain('private config content');
        await expect(
          nativeReadTool.execute(context, { path: daemon.locator(sibling) }),
        ).resolves.toMatchObject({
          status: 'error',
          type: 'path_not_registered',
        });

        const policy = compileToolPermissionMap(
          {
            read: { allow: true },
            write: { allow: true, reject: [{ field: 'path', literal: path }] },
          },
          'guidance-test',
        );

        await expect(
          runTool(
            nativeWriteTool,
            { path, content: 'rejected environment', replace: true },
            {
              ...context,
              permissionPolicy: policy,
              toolCallId: 'rejected-write',
            },
            5,
          ),
        ).resolves.toMatchObject({
          status: 'error',
          type: 'permission_denied',
        });
        const unchanged = await nativeReadTool.execute(context, { path });

        if (unchanged.status === 'error') throw new Error(unchanged.type);
        expect(unchanged.content).toContain('original environment');
        await expect(
          runTool(
            nativeWriteTool,
            { path, content: 'edited environment', replace: true },
            { ...context, toolCallId: 'edit-guidance' },
            5,
          ),
        ).resolves.toMatchObject({ status: 'success', replaced: true });
        const same = attemptOf(daemon, instructionsSeenPaths([stored]));
        same.producer.observeToolCall?.(
          readCall(daemon.locator(join(base, 'x.ts'))),
        );
        await same.prepare();
        expect(same.staged).toEqual([]);
        expect(stored.data.text).toContain('original environment');
        const next = attemptOf(daemon);
        next.producer.observeToolCall?.(
          readCall(daemon.locator(join(base, 'x.ts'))),
        );
        await next.prepare();
        expect(next.staged[0].data.text).toContain('edited environment');
        expect(next.staged[0].data.text).not.toContain('rejected environment');
      });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('loads the entered chain from the containing registered root', async () => {
    const base = await temporaryBase();

    try {
      await writeAt(base, 'repo/AGENTS.md', 'repo rules\n');
      await writeAt(base, 'repo/apps/api/AGENTS.md', 'api rules\n');

      await withLocalDaemon([base], async (daemon) => {
        const attempt = attemptOf(daemon);
        const root = daemon.locator(join(base, 'repo', 'apps', 'api'));

        attempt.producer.observeToolCall?.(entryCall(root));
        await attempt.prepare();

        expect(attempt.staged).not.toEqual([]);
        expect(blockPaths(attempt.staged[0])).toEqual([
          daemon.locator(join(base, 'repo', 'AGENTS.md')),
          daemon.locator(join(base, 'repo', 'apps', 'api', 'AGENTS.md')),
        ]);
      });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('a host chain stops at the registered root', async () => {
    const base = await temporaryBase();

    try {
      await writeAt(base, 'AGENTS.md', 'above the root rules\n');
      await writeAt(base, 'repo/AGENTS.md', 'inside the root rules\n');

      // Only `/repo` is registered: the chain may not read the file above it.
      await withLocalDaemon([join(base, 'repo')], async (daemon) => {
        const attempt = attemptOf(daemon);

        attempt.producer.observeToolCall?.(
          entryCall(daemon.locator(join(base, 'repo'))),
        );
        await attempt.prepare();

        const loaded = attempt.staged.flatMap(blockPaths);

        expect(loaded).toEqual([
          daemon.locator(join(base, 'repo', 'AGENTS.md')),
        ]);
        expect(loaded).not.toContain(daemon.locator(join(base, 'AGENTS.md')));
      });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('walks a touched file’s ancestors inside the registered root', async () => {
    const base = await temporaryBase();

    try {
      await writeAt(base, 'other/AGENTS.md', 'other rules\n');
      await writeAt(base, 'other/src/x.ts', 'export const x = 1;\n');
      await writeAt(base, 'repo/AGENTS.md', 'repo rules\n');

      await withLocalDaemon([base], async (daemon) => {
        const attempt = attemptOf(daemon);
        const workspace = daemon.locator(join(base, 'repo'));

        attempt.producer.observeToolCall?.(
          readCall(
            daemon.locator(join(base, 'other', 'src', 'x.ts')),
            workspace,
          ),
        );
        await attempt.prepare();

        // The file is outside the Workspace but inside the registered root,
        // and the Workspace root's own file was already loaded.
        expect(blockPaths(attempt.staged[0])).toEqual([
          daemon.locator(join(base, 'other', 'AGENTS.md')),
        ]);
      });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('reads nothing when no registered root contains the target', async () => {
    const base = await temporaryBase();

    try {
      await writeAt(base, 'repo/AGENTS.md', 'repo rules\n');
      await writeAt(base, 'other/AGENTS.md', 'other rules\n');
      await writeAt(base, 'other/x.ts', 'export const x = 1;\n');

      await withLocalDaemon([join(base, 'repo')], async (daemon) => {
        const attempt = attemptOf(daemon);

        attempt.producer.observeToolCall?.(
          readCall(daemon.locator(join(base, 'other', 'x.ts'))),
        );
        await attempt.prepare();

        expect(attempt.staged).toEqual([]);
      });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
