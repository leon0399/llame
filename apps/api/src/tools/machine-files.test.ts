import { drizzle } from 'drizzle-orm/postgres-js';

import {
  BYTES_CHUNK_BYTES,
  PATH_NOT_REGISTERED_MESSAGE,
} from '@workspace/machine-protocol';
import { type MediaReadHook } from '@workspace/native-file-tools';
import { isRecord } from '@workspace/runtime-safety';

import { BUILT_IN_DEFAULTS } from '../instance-config/llame-config-defaults';
import { BashJobRegistry } from '../jobs/bash-job-registry';
import { BashJobRegistryRunStageService } from '../jobs/bash-job-registry-run-stage.service';
import { type Db } from '../db/tenant-db.service';
import { MachineConnector } from '../machines/machine-connector.service';
import { parseMachineLocator } from '../machines/machine-locator';
import { type MachineStatusView } from '../machines/machines-status';
import { NativeFilesRepository } from '../runs/native-files-repository';
import { RunEventsRepository } from '../runs/runs-repository';
import {
  createProtocolPeer,
  type PeerSession,
  type ProtocolPeer,
  type ProtocolPeerOptions,
} from '../testing/machine-protocol-peer';
import { bashTool } from './bash';
import { bashTarget } from './bash-target';
import { executeMachineNative } from './machine-files';
import {
  nativeEditTool,
  nativeReadTool,
  nativeWriteTool,
} from './native-files';
import { runTool } from './runner';
import { compileToolPermissionMap } from './permissions/compile-permissions';
import { compileTestPermissionPolicy } from '../testing/tool-permission-policy';
import { type ToolContext } from './types';
import { type ToolMediaStore } from '../media/tool-media-store';
import { createWorkspaceRootCell } from './workspace-path';

const MACHINES = {
  ssh: { knownHostsFile: '/etc/llame/machine_known_hosts' },
  hosts: {
    devl: { destination: 'box' },
    gpu: { destination: 'me@gpu.lan:2222' },
  },
};

/** The facts a handshake reports: the listing shows only the OS and arch. */
const FACTS = {
  os: 'linux',
  arch: 'x64',
  kernel: '6.8.0-45-generic',
  cpuCount: 8,
  totalMemoryBytes: 16_000_000_000,
  rootDisks: [{ root: '/srv/app', totalBytes: 500_000_000_000 }],
} as const;

const STATUS: ReadonlyArray<MachineStatusView> = [
  {
    name: 'devl',
    status: 'online',
    lastSeenAt: '2026-10-18T00:00:00.000Z',
    failureReason: null,
    hubProtocolVersion: 1,
    daemonProtocolVersion: 1,
    daemonVersion: '1.0.0',
    facts: FACTS,
    factsCapturedAt: new Date('2026-10-18T00:00:00.000Z'),
    roots: ['/srv/app'],
  },
  {
    name: 'gpu',
    status: 'offline',
    lastSeenAt: null,
    failureReason: 'unreachable',
    hubProtocolVersion: 1,
    daemonProtocolVersion: null,
    daemonVersion: null,
    facts: null,
    factsCapturedAt: null,
    roots: [],
  },
];

type Fixture = {
  readonly peer: ProtocolPeer;
  readonly connector: MachineConnector;
};

function fixture(options: ProtocolPeerOptions = {}): Fixture {
  const peer = createProtocolPeer(options);

  const connector = new MachineConnector({
    machines: MACHINES,
    hubVersion: '9.9.9',
    bindIdentity: () => Promise.resolve('match'),
    transportFactory: peer.factory,
    handshakeTimeoutMs: 2000,
  });

  return { peer, connector };
}

function context(
  connector: MachineConnector,
  overrides: Partial<ToolContext> = {},
): ToolContext {
  const db: Db = drizzle.mock();

  return {
    userId: 'owner',
    chatId: 'chat',
    runId: 'run',
    nativeDeliverySequence: 1,
    toolCallId: 'call',
    permissionPolicy: compileTestPermissionPolicy(),
    tenantDb: {
      runAs: <T>(_userId: string, callback: (tx: Db) => Promise<T>) =>
        callback(db),
    },
    machines: connector,
    executionPaths: {
      admit: vi.fn().mockResolvedValue({
        useId: 'test-use',
        ownerUserId: 'owner',
        machineName: 'devl',
        machineInstanceId: 'test-instance',
        ack: { epoch: 'test-epoch', evidenceId: 'test-evidence' },
      }),
      settleConfirmed: vi.fn().mockResolvedValue(undefined),
      markUnknown: vi.fn().mockResolvedValue(undefined),
    },
    machineStatus: { list: () => Promise.resolve(STATUS) },
    machineAttemptKey: 'attempt-1',
    ...overrides,
    configuredCredentials: overrides.configuredCredentials ?? [],
  };
}

/** The durable fence, stubbed: these tests are about what the tool asks for. */
function stubFence() {
  const begin = vi
    .spyOn(NativeFilesRepository.prototype, 'begin')
    .mockResolvedValue(undefined);

  const append = vi
    .spyOn(RunEventsRepository.prototype, 'append')
    .mockResolvedValue({
      runId: 'run',
      sequence: 1,
      eventType: 'native.result',
      payload: null,
      createdAt: new Date(),
    });

  return { begin, append };
}

function mediaStore(result: 'image' | 'not-media' = 'image') {
  const handed: Array<{ locator: string; byteSize: number; bytes: Buffer }> =
    [];

  const store: ToolMediaStore = {
    readMedia:
      (locator): MediaReadHook =>
      async ({ byteSize, readBytes }) => {
        const bytes = await readBytes();
        handed.push({ locator, byteSize, bytes });

        return result === 'not-media'
          ? { status: 'error', type: 'unsupported_media_type', message: 'no' }
          : {
              status: 'success',
              kind: 'image',
              mediaType: 'image/png',
              width: 10,
              height: 20,
            };
      },
    findMedia: () => Promise.resolve(undefined),
  };

  return { store, handed };
}

const READ_FILE = {
  status: 'success',
  kind: 'file',
  path: 'machine://devl/srv/app/README.md',
  content: '1: hello',
  truncated: false,
};

describe('Machine native reads', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reads on the configured Machine and reports its locator', async () => {
    const { peer, connector } = fixture({
      answers: { 'fs.read': { value: READ_FILE } },
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/app/README.md' },
      context(connector),
      5,
    );

    expect(result).toEqual(READ_FILE);
    const session = await peer.session(0);
    expect(session.calls).toEqual([
      {
        method: 'fs.read',
        params: {
          envelope: {
            runId: 'run',
            attemptId: 'attempt-1',
            toolCallId: 'call',
            deliverySeq: 1,
            budgetMs: 5000,
          },
          executionPathAck: {
            epoch: 'test-epoch',
            evidenceId: 'test-evidence',
          },
          path: '/srv/app/README.md',
          options: { displayPrefix: 'machine://devl' },
        },
      },
    ]);
  });

  it('admits the canonical Machine file before reading and settles it after the response', async () => {
    const { peer, connector } = fixture({
      answers: { 'fs.read': { value: READ_FILE } },
    });

    const handle = {
      useId: 'use-1',
      ownerUserId: 'owner',
      machineName: 'devl',
      machineInstanceId: 'instance-1',
      ack: { epoch: 'epoch-1', evidenceId: 'evidence-1' },
    };

    const admit = vi.fn().mockResolvedValue(handle);
    const settleConfirmed = vi.fn().mockResolvedValue(undefined);
    const markUnknown = vi.fn().mockResolvedValue(undefined);

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://devl/srv/app/README.md' },
        context(connector, {
          executionPaths: { admit, settleConfirmed, markUnknown },
        }),
        5,
      ),
    ).resolves.toEqual(READ_FILE);
    expect(admit).toHaveBeenCalledWith({
      ownerUserId: 'owner',
      chatId: 'chat',
      runId: 'run',
      source: { kind: 'native_attempt', toolCallId: 'call' },
      machineName: 'devl',
      canonicalPath: '/srv/app/README.md',
      fileOperation: true,
    });
    expect(settleConfirmed).toHaveBeenCalledWith(handle);
    expect(markUnknown).not.toHaveBeenCalled();
    const session = await peer.session(0);
    expect(session.calls[0]?.params).toMatchObject({
      executionPathAck: handle.ack,
    });
  });

  it('reads a selector from an exact entry when the literal filename is unregistered', async () => {
    const { peer, connector } = fixture({
      answer: (call) => {
        if (call.method !== 'fs.read') return undefined;

        if (
          isRecord(call.params) &&
          call.params['path'] === '/srv/app/README.md:raw:L1-2000'
        )
          return { error: 'path_not_registered' };

        return { value: { ...READ_FILE, content: 'hello' } };
      },
    });

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://devl/srv/app/README.md:raw:L1-2000' },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({ status: 'success', content: 'hello' });
    const session = await peer.session(0);
    expect(session.calls.map((call) => call.params)).toMatchObject([
      {
        path: '/srv/app/README.md:raw:L1-2000',
        options: { displayPrefix: 'machine://devl' },
      },
      {
        path: '/srv/app/README.md',
        options: { displayPrefix: 'machine://devl', selector: 'raw:L1-2000' },
      },
    ]);
  });

  it.each(['path_not_registered', 'internal'] as const)(
    'does not bypass %s on the selected path',
    async (error) => {
      const { peer, connector } = fixture({
        answers: { 'fs.read': { error } },
      });

      await expect(
        runTool(
          nativeReadTool,
          { path: 'machine://devl/srv/exact.md:raw:L1-2000' },
          context(connector),
          5,
        ),
      ).resolves.toMatchObject({
        status: 'error',
        type: error === 'internal' ? 'machine_unavailable' : error,
      });
      const session = await peer.session(0);
      expect(session.calls).toHaveLength(
        error === 'path_not_registered' ? 2 : 1,
      );
    },
  );

  it('preserves a selector-shaped suffix as literal path text', async () => {
    const { peer, connector } = fixture({
      answers: { 'fs.read': { value: READ_FILE } },
    });

    await runTool(
      nativeReadTool,
      { path: 'MACHINE://DEVL/srv/app/README.md:1-5' },
      context(connector),
      5,
    );
    const session = await peer.session(0);
    expect(session.calls[0]?.params).toMatchObject({
      path: '/srv/app/README.md:1-5',
      options: { displayPrefix: 'machine://devl' },
    });
  });

  it('sends an encoded colon as path text, not as a selector', async () => {
    const { peer, connector } = fixture({
      answers: {
        'fs.read': {
          value: { ...READ_FILE, path: 'machine://devl/srv/report:2' },
        },
      },
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/report%3A2' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      path: 'machine://devl/srv/report%3A2',
    });
    const session = await peer.session(0);
    expect(session.calls[0]?.params).toStrictEqual({
      envelope: {
        runId: 'run',
        attemptId: 'attempt-1',
        toolCallId: 'call',
        deliverySeq: 1,
        budgetMs: 5000,
      },
      executionPathAck: {
        epoch: 'test-epoch',
        evidenceId: 'test-evidence',
      },
      path: '/srv/report:2',
      options: { displayPrefix: 'machine://devl' },
    });
  });

  it('re-encodes a reported path so a locator with # round-trips', async () => {
    const { peer, connector } = fixture({
      answers: {
        'fs.read': {
          value: {
            status: 'success',
            kind: 'file',
            path: 'machine://devl/srv/a#b.md',
            realPath: 'machine://devl/srv/a#b.md',
            content: '1: body',
            truncated: false,
          },
        },
      },
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/a%23b.md' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      path: 'machine://devl/srv/a%23b.md',
      realPath: 'machine://devl/srv/a%23b.md',
    });
    const session = await peer.session(0);
    expect(session.calls[0]?.params).toMatchObject({ path: '/srv/a#b.md' });
  });

  it('re-encodes a directory listing header', async () => {
    const { connector } = fixture({
      answers: {
        'fs.read': {
          value: {
            status: 'success',
            kind: 'directory',
            path: 'machine://devl/srv/a#b',
            content: 'machine://devl/srv/a#b\n  - note.md',
            truncated: false,
          },
        },
      },
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/a%23b' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      path: 'machine://devl/srv/a%23b',
      content: 'machine://devl/srv/a%23b\n  - note.md',
    });
  });

  it('refuses an unconfigured Machine without opening a link', async () => {
    const { peer, connector } = fixture();
    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://nope/etc/hostname' },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'machine_not_found' });
    expect(peer.sessions).toHaveLength(0);
  });

  it('refuses a malformed locator as invalid_path', async () => {
    const { connector } = fixture();
    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://Dev_L/etc/hostname' },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'invalid_path' });
  });

  it('reports an unreachable Machine as machine_unavailable', async () => {
    const { connector } = fixture({
      openFailure: () => 'ssh: connect to host box port 22: Connection refused',
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/app/a.ts' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'machine_unavailable',
    });
    expect(result).toHaveProperty(
      'message',
      expect.stringContaining('could not be reached'),
    );
  });

  it('maps a bare absolute path inside a Machine Workspace', async () => {
    const { peer, connector } = fixture({
      answers: { 'fs.read': { value: READ_FILE } },
    });

    const result = await runTool(
      nativeReadTool,
      { path: '/srv/app/README.md' },
      context(connector, {
        workspaceRoot: createWorkspaceRootCell('machine://devl/srv/app'),
      }),
      5,
    );

    expect(result).toMatchObject({ path: 'machine://devl/srv/app/README.md' });
    const session = await peer.session(0);
    expect(session.calls[0]?.params).toMatchObject({
      path: '/srv/app/README.md',
      options: { displayPrefix: 'machine://devl' },
    });
  });

  it('resolves a relative path on a Machine Workspace', async () => {
    const { peer, connector } = fixture({
      answers: { 'fs.read': { value: READ_FILE } },
    });

    await runTool(
      nativeReadTool,
      { path: 'README.md' },
      context(connector, {
        workspaceRoot: createWorkspaceRootCell('machine://devl/srv/app'),
      }),
      5,
    );
    const session = await peer.session(0);
    expect(session.calls[0]?.params).toMatchObject({
      path: '/srv/app/README.md',
    });
  });

  it('refuses a local path with no current Machine', async () => {
    const { connector } = fixture();
    await expect(
      runTool(nativeReadTool, { path: '/etc/hostname' }, context(connector), 5),
    ).resolves.toMatchObject({
      status: 'error',
      type: 'invalid_path',
      message:
        'No current Machine: configure machines.default or enter a Workspace.',
    });
  });

  it('treats an unconfigured feature as an unknown scheme', async () => {
    const peer = createProtocolPeer();

    const connector = new MachineConnector({
      machines: undefined,
      hubVersion: '9.9.9',
      bindIdentity: () => Promise.resolve('match'),
    });

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://devl/srv/app/a.ts' },
        context(connector),
        5,
      ),
    ).resolves.toEqual({
      status: 'error',
      type: 'invalid_path',
      message: 'This path scheme is not available.',
    });
    expect(peer.sessions).toHaveLength(0);
  });
});

describe('Machine listings', () => {
  afterEach(() => vi.restoreAllMocks());

  it('lists a Machine root set as locators', async () => {
    const { peer, connector } = fixture({
      answers: {
        'paths.list': {
          value: {
            paths: [
              { path: '/srv/app', recursive: true },
              { path: '/home/me', recursive: true },
            ],
            instructionFile: null,
          },
        },
      },
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'machine://devl' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      path: 'machine://devl',
      content: '- machine://devl/srv/app/\n- machine://devl/home/me/',
    });
    const session = await peer.session(0);
    expect(session.requests).toEqual(['paths.list']);
  });

  it('preserves mixed entry order and marks only directory roots', async () => {
    const { connector } = fixture({
      answers: {
        'paths.list': {
          value: {
            paths: [
              { path: '/srv/notes.md', recursive: false },
              { path: '/srv/app/', recursive: true },
              { path: '/srv/machine/LLAME.md', recursive: false },
            ],
            instructionFile: '/srv/machine/LLAME.md',
          },
        },
      },
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'machine://devl' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      path: 'machine://devl',
      content:
        '- machine://devl/srv/notes.md\n' +
        '- machine://devl/srv/app/\n' +
        '- machine://devl/srv/machine/LLAME.md',
    });
    expect(parseMachineLocator('machine://devl/srv/notes.md')).toEqual({
      kind: 'path',
      name: 'devl',
      path: '/srv/notes.md',
    });
  });

  it('bounds paths and deduplicates address and scope before limiting', async () => {
    const longPath = `/${'a'.repeat(5000)}`;

    const { connector } = fixture({
      answers: {
        'paths.list': {
          value: {
            paths: [
              ...Array.from({ length: 70 }, () => ({
                path: '/srv/shared',
                recursive: false,
              })),
              { path: '/srv/shared', recursive: true },
              { path: 'relative', recursive: false },
              { path: longPath, recursive: false },
              ...Array.from({ length: 70 }, (_, index) => ({
                path: `/srv/${index}`,
                recursive: false,
              })),
            ],
            instructionFile: null,
          },
        },
      },
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'machine://devl' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      content: [
        '- machine://devl/srv/shared',
        '- machine://devl/srv/shared/',
        `- machine://devl${longPath.slice(0, 4096)}`,
        ...Array.from(
          { length: 61 },
          (_, index) => `- machine://devl/srv/${index}`,
        ),
      ].join('\n'),
    });
  });

  it('says so when a Machine has no registered paths', async () => {
    const { connector } = fixture({
      answers: {
        'paths.list': { value: { paths: [], instructionFile: null } },
      },
    });

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://devl' },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({ content: '(no registered paths)' });
  });

  it('refuses an unconfigured Machine root set without a link', async () => {
    const { peer, connector } = fixture();
    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://nope' },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'machine_not_found' });
    expect(peer.sessions).toHaveLength(0);
  });

  it('refuses both listing forms for a mutation without effect', async () => {
    const { peer, connector } = fixture();

    for (const path of ['machine://', 'machine://devl']) {
      await expect(
        runTool(nativeWriteTool, { path, content: 'x' }, context(connector), 5),
      ).resolves.toMatchObject({
        status: 'error',
        type: 'unsupported_operation',
      });
    }

    expect(peer.sessions).toHaveLength(0);
  });

  it('reports a Machine refusal for roots as a settled result', async () => {
    const { connector } = fixture({
      answers: { 'paths.list': { error: 'path_not_registered' } },
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'machine://devl' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'path_not_registered',
      message: PATH_NOT_REGISTERED_MESSAGE,
    });
  });
});

describe('Machine media', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reads a 5 MiB image through fs.bytes as a local read would', async () => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(5 * 1024 * 1024, 7),
    ]);

    const { peer, connector } = fixture({
      answers: {
        'fs.read': {
          value: {
            status: 'error',
            type: 'invalid_utf8',
            message: 'The file is not valid UTF-8.',
          },
        },
        'fs.bytes': { hold: true },
      },
    });

    const { store, handed } = mediaStore();

    const call = runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/shot.png' },
      context(connector, { media: store }),
      5,
    );

    const session = await peer.session(0);
    await session.awaitRequests(2);
    await flushMicrotasks();
    sendChunks(session, bytes);
    session.release('fs.bytes', {
      size: bytes.byteLength,
      mediaType: 'image/png',
    });
    await expect(call).resolves.toEqual({
      status: 'success',
      kind: 'image',
      mediaType: 'image/png',
      width: 10,
      height: 20,
      path: 'machine://devl/srv/shot.png',
    });
    expect(handed).toHaveLength(1);
    expect(handed[0]?.byteSize).toBe(bytes.byteLength);
    expect(handed[0]?.bytes.equals(bytes)).toBe(true);
  });

  it('refuses text bytes read through the image media path', async () => {
    const bytes = Buffer.from('plain text, not an image');

    const { peer, connector } = fixture({
      answers: {
        'fs.read': {
          value: {
            status: 'error',
            type: 'invalid_utf8',
            message: 'The file is not valid UTF-8.',
          },
        },
        'fs.bytes': { hold: true },
      },
    });

    const { store, handed } = mediaStore();

    const call = runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/notes.txt' },
      context(connector, { media: store }),
      5,
    );

    const session = await peer.session(0);
    await session.awaitRequests(2);
    await flushMicrotasks();
    sendChunks(session, bytes);
    session.release('fs.bytes', {
      size: bytes.byteLength,
      mediaType: 'application/octet-stream',
    });

    await expect(call).resolves.toMatchObject({
      status: 'error',
      type: 'unsupported_media_type',
    });
    expect(handed).toHaveLength(0);
  });

  it('asks the bytes for a literal filename a selector-shaped suffix named', async () => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32, 7),
    ]);

    const { peer, connector } = fixture({
      answers: {
        'fs.read': {
          value: { status: 'error', type: 'invalid_utf8', message: 'no' },
        },
        'fs.bytes': { hold: true },
      },
    });

    const call = runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/shot.png:1' },
      context(connector, { media: mediaStore().store }),
      5,
    );

    const session = await peer.session(0);
    await session.awaitRequests(2);
    // The daemon's text read preferred the literal file, so the bytes must be
    // that file's, without the split selector applied to them.
    expect(session.calls[1]?.params).toMatchObject({ path: '/srv/shot.png:1' });
    await flushMicrotasks();
    sendChunks(session, bytes);
    session.release('fs.bytes', {
      size: bytes.byteLength,
      mediaType: 'image/png',
    });
    await expect(call).resolves.toEqual({
      status: 'success',
      kind: 'image',
      mediaType: 'image/png',
      width: 10,
      height: 20,
      path: 'machine://devl/srv/shot.png%3A1',
    });
    expect(session.calls).toHaveLength(2);
  });

  it('refuses a selector on an image', async () => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32, 7),
    ]);

    const { peer, connector } = fixture({
      answer: (call) => {
        if (call.method !== 'fs.bytes') return undefined;
        const path = isRecord(call.params) ? call.params['path'] : undefined;

        // No literal file ends in the selector, so the split path is the one
        // the daemon read, and its selector still refuses.
        return path === '/srv/shot.png:1-2'
          ? {
              value: {
                status: 'error',
                type: 'not_regular_file',
                message: 'no',
              },
            }
          : undefined;
      },
      answers: {
        'fs.read': {
          value: { status: 'error', type: 'invalid_utf8', message: 'no' },
        },
        'fs.bytes': { hold: true },
      },
    });

    const call = runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/shot.png:1-2' },
      context(connector, { media: mediaStore().store }),
      5,
    );

    const session = await peer.session(0);
    await session.awaitRequests(2);
    await flushMicrotasks();
    sendChunks(session, bytes);
    session.release('fs.bytes', {
      size: bytes.byteLength,
      mediaType: 'image/png',
    });
    await expect(call).resolves.toMatchObject({
      status: 'error',
      type: 'invalid_selector',
      message: 'An image or PDF is read without a selector.',
    });
    expect(session.calls.map((request) => request.method)).toEqual([
      'fs.read',
      'fs.bytes',
      'fs.bytes',
    ]);
  });

  it.each(['path_not_registered', 'internal'] as const)(
    'does not bypass %s on media probes',
    async (error) => {
      const { peer, connector } = fixture({
        answer: (call) => {
          if (call.method === 'fs.bytes') return { error };

          if (call.method !== 'fs.read') return undefined;

          return isRecord(call.params) &&
            call.params['path'] === '/srv/shot.png:1'
            ? { error: 'path_not_registered' }
            : {
                value: { status: 'error', type: 'invalid_utf8', message: 'no' },
              };
        },
      });

      await expect(
        runTool(
          nativeReadTool,
          { path: 'machine://devl/srv/shot.png:1' },
          context(connector, { media: mediaStore().store }),
          5,
        ),
      ).resolves.toMatchObject({
        status: 'error',
        type: error === 'internal' ? 'machine_unavailable' : error,
      });
      const session = await peer.session(0);
      const probes = session.calls.filter((call) => call.method === 'fs.bytes');
      expect(probes).toHaveLength(error === 'internal' ? 1 : 2);

      if (error === 'path_not_registered')
        expect(probes[1]?.params).toMatchObject({ path: '/srv/shot.png' });
    },
  );

  it.each(['not_found', 'path_not_registered'] as const)(
    'asks the split media path when the literal filename returns %s',
    async (failure) => {
      const bytes = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(32, 7),
      ]);

      const { peer, connector } = fixture({
        answer: (call) => {
          if (call.method !== 'fs.bytes') return undefined;
          const path = isRecord(call.params) ? call.params['path'] : undefined;

          // No literal file ends in the selector: the daemon says so, and the
          // split path is the file to read.
          if (path !== '/srv/shot.png:1') return undefined;

          return failure === 'path_not_registered'
            ? { error: failure }
            : { value: { status: 'error', type: failure, message: 'no' } };
        },
        answers: {
          'fs.read': {
            value: { status: 'error', type: 'invalid_utf8', message: 'no' },
          },
          'fs.bytes': { hold: true },
        },
      });

      const call = runTool(
        nativeReadTool,
        { path: 'machine://devl/srv/shot.png:1' },
        context(connector, { media: mediaStore().store }),
        5,
      );

      const session = await peer.session(0);
      await session.awaitRequests(2);
      await flushMicrotasks();
      sendChunks(session, bytes);
      session.release('fs.bytes', {
        size: bytes.byteLength,
        mediaType: 'image/png',
      });
      // The missing literal file is no answer to the read: the split path's own
      // selector refusal is what the call reports.
      await expect(call).resolves.toMatchObject({
        status: 'error',
        type: 'invalid_selector',
        message: 'An image or PDF is read without a selector.',
      });
      expect(session.calls.map((request) => request.method)).toEqual([
        'fs.read',
        'fs.bytes',
        'fs.bytes',
      ]);
      expect(session.calls[2]?.params).toMatchObject({ path: '/srv/shot.png' });
    },
  );

  it('refuses non-media bytes with unsupported_media_type', async () => {
    const bytes = Buffer.from([0x00, 0x01, 0x02, 0x03]);

    const { peer, connector } = fixture({
      answers: {
        'fs.read': {
          value: { status: 'error', type: 'invalid_utf8', message: 'no' },
        },
        'fs.bytes': { hold: true },
      },
    });

    const call = runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/data.bin' },
      context(connector, { media: mediaStore().store }),
      5,
    );

    const session = await peer.session(0);
    await session.awaitRequests(2);
    await flushMicrotasks();
    sendChunks(session, bytes);
    session.release('fs.bytes', {
      size: bytes.byteLength,
      mediaType: 'application/octet-stream',
    });
    await expect(call).resolves.toMatchObject({
      status: 'error',
      type: 'unsupported_media_type',
    });
  });

  it('refuses when the streamed byte count does not match the metadata', async () => {
    const { peer, connector } = fixture({
      answers: {
        'fs.read': {
          value: { status: 'error', type: 'invalid_utf8', message: 'no' },
        },
        'fs.bytes': { hold: true },
      },
    });

    const call = runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/shot.png' },
      context(connector, { media: mediaStore().store }),
      5,
    );

    const session = await peer.session(0);
    await session.awaitRequests(2);
    await flushMicrotasks();
    session.release('fs.bytes', { size: 99, mediaType: 'image/png' });
    await expect(call).resolves.toMatchObject({
      status: 'error',
      type: 'machine_protocol_error',
    });
  });

  it('passes a byte-level refusal through', async () => {
    const { connector } = fixture({
      answers: {
        'fs.read': {
          value: { status: 'error', type: 'invalid_utf8', message: 'no' },
        },
        'fs.bytes': {
          value: { status: 'error', type: 'media_too_large', message: 'big' },
        },
      },
    });

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://devl/srv/shot.png' },
        context(connector, { media: mediaStore().store }),
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'media_too_large' });
  });

  it('keeps the text refusal when the byte answer says the target is not media', async () => {
    const { connector } = fixture({
      answers: {
        'fs.read': {
          value: { status: 'error', type: 'invalid_utf8', message: 'no' },
        },
        'fs.bytes': {
          value: {
            status: 'error',
            type: 'unsupported_media_type',
            message: 'no',
          },
        },
      },
    });

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://devl/srv/app/libfoo.so' },
        context(connector, { media: mediaStore().store }),
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'invalid_utf8' });
  });

  it('does not take the media path without a media store', async () => {
    const { connector } = fixture({
      answers: {
        'fs.read': {
          value: { status: 'error', type: 'invalid_utf8', message: 'no' },
        },
      },
    });

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://devl/srv/shot.png' },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'invalid_utf8' });
  });
});

/** The tool registers its notification handler on the microtask after it sends
 *  the request; the in-process peer writes from its own data event, so a test
 *  must let those microtasks run before it answers. */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function sendChunks(session: PeerSession, bytes: Buffer): void {
  for (
    let offset = 0, seq = 1;
    offset < bytes.byteLength;
    offset += BYTES_CHUNK_BYTES, seq += 1
  ) {
    session.notify('fs.bytes', 'bytes', {
      seq,
      data: bytes
        .subarray(offset, offset + BYTES_CHUNK_BYTES)
        .toString('base64'),
    });
  }
}

describe('Machine mutations', () => {
  afterEach(() => vi.restoreAllMocks());

  it('edits through the unbound fence and reports the locator', async () => {
    const { begin, append } = stubFence();

    const { peer, connector } = fixture({
      answers: {
        'fs.edit': {
          value: {
            status: 'success',
            operation: 'edit',
            path: 'machine://devl/srv/app/a.ts',
            replacements: 1,
            content: '1: new\n',
            shownRange: { startLine: 1, endLine: 1 },
            truncated: false,
            lineCount: 1,
            display: { startLine: 1 },
          },
        },
      },
    });

    const result = await runTool(
      nativeEditTool,
      {
        path: 'machine://devl/srv/app/a.ts',
        oldText: 'old',
        newText: 'new',
      },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      path: 'machine://devl/srv/app/a.ts',
    });
    expect(begin).toHaveBeenCalledWith(
      expect.objectContaining({
        fence: { bound: false },
        operation: 'edit',
        path: 'machine://devl/srv/app/a.ts',
      }),
    );
    expect(append).toHaveBeenCalledWith(
      'run',
      'native.result',
      expect.objectContaining({ toolCallId: 'call', result }),
    );
    const session = await peer.session(0);
    expect(session.calls.at(-1)?.params).toMatchObject({
      path: '/srv/app/a.ts',
      oldText: 'old',
      newText: 'new',
      options: { displayPrefix: 'machine://devl' },
    });
  });

  it('forwards the daemon bound cut through the cap', async () => {
    stubFence();

    const { connector } = fixture({
      answers: {
        'fs.edit': {
          value: {
            status: 'success',
            operation: 'edit',
            path: 'machine://devl/srv/app/a.ts',
            replacements: 1,
            content: '1: new\n',
            shownRange: { startLine: 1, endLine: 1 },
            truncated: true,
            cut: true,
            lineCount: 400,
            display: { startLine: 1 },
          },
        },
      },
    });

    const result = await runTool(
      nativeEditTool,
      {
        path: 'machine://devl/srv/app/a.ts',
        oldText: 'old',
        newText: 'new',
      },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      truncated: true,
      cut: true,
    });
  });

  it('creates through fs.write and keeps created', async () => {
    stubFence();

    const { peer, connector } = fixture({
      answers: {
        'fs.write': {
          value: {
            status: 'success',
            operation: 'write',
            path: 'machine://devl/srv/app/new.txt',
            created: true,
            lineCount: 1,
          },
        },
      },
    });

    await expect(
      runTool(
        nativeWriteTool,
        { path: 'machine://devl/srv/app/new.txt', content: 'x' },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({ status: 'success', created: true });
    const session = await peer.session(0);
    expect(session.calls.at(-1)?.params).toMatchObject({
      path: '/srv/app/new.txt',
      content: 'x',
    });
  });

  it('refuses a selector before any effect', async () => {
    const { begin } = stubFence();
    const { peer, connector } = fixture();
    await expect(
      runTool(
        nativeEditTool,
        { path: 'machine://devl/srv/app/a.ts:1-2', oldText: 'a', newText: 'b' },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'invalid_selector' });
    expect(begin).not.toHaveBeenCalled();
    expect(peer.sessions).toHaveLength(0);
  });

  it('edits a path whose name encodes a colon', async () => {
    stubFence();

    const { peer, connector } = fixture({
      answers: {
        'fs.edit': {
          value: {
            status: 'success',
            operation: 'edit',
            path: 'machine://devl/srv/report:2',
            replacements: 1,
            content: '1: new\n',
            shownRange: { startLine: 1, endLine: 1 },
            truncated: false,
            lineCount: 1,
            display: { startLine: 1 },
          },
        },
      },
    });

    const result = await runTool(
      nativeEditTool,
      {
        path: 'machine://devl/srv/report%3A2',
        oldText: 'old',
        newText: 'new',
      },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      path: 'machine://devl/srv/report%3A2',
    });
    const session = await peer.session(0);
    expect(session.calls.at(-1)?.params).toMatchObject({
      path: '/srv/report:2',
      oldText: 'old',
      newText: 'new',
    });
    expect(session.calls.at(-1)?.params).not.toHaveProperty('options.selector');
  });

  it('writes a path whose name encodes a colon', async () => {
    stubFence();

    const { peer, connector } = fixture({
      answers: {
        'fs.write': {
          value: {
            status: 'success',
            operation: 'write',
            path: 'machine://devl/srv/report:2',
            created: true,
            lineCount: 1,
          },
        },
      },
    });

    await expect(
      runTool(
        nativeWriteTool,
        { path: 'machine://devl/srv/report%3A2', content: 'x' },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({
      status: 'success',
      created: true,
      path: 'machine://devl/srv/report%3A2',
    });
    const session = await peer.session(0);
    expect(session.calls.at(-1)?.params).toMatchObject({
      path: '/srv/report:2',
      content: 'x',
    });
  });

  it('records no attempt when the Machine is unreachable before dispatch', async () => {
    const { begin } = stubFence();

    const { connector } = fixture({
      openFailure: () => 'ssh: connect to host box port 22: Connection refused',
    });

    await expect(
      runTool(
        nativeEditTool,
        { path: 'machine://devl/srv/app/a.ts', oldText: 'a', newText: 'b' },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({
      status: 'error',
      type: 'machine_unavailable',
    });
    expect(begin).not.toHaveBeenCalled();
  });

  it('settles a session lost after dispatch as outcome_unknown', async () => {
    const { append } = stubFence();

    const { peer, connector } = fixture({
      answers: { 'fs.edit': { hold: true } },
    });

    const call = runTool(
      nativeEditTool,
      { path: 'machine://devl/srv/app/a.ts', oldText: 'a', newText: 'b' },
      context(connector),
      5,
    );

    const session = await peer.session(0);
    await session.awaitRequests(1);
    session.drop({ code: 255, diagnostic: 'Connection reset by peer' });
    await expect(call).resolves.toMatchObject({
      status: 'error',
      type: 'outcome_unknown',
    });
    expect(append).toHaveBeenCalledWith(
      'run',
      'native.result',
      expect.objectContaining({ toolCallId: 'call' }),
    );
    expect(append.mock.calls[0]?.[2]).toMatchObject({
      result: { type: 'outcome_unknown' },
    });
    expect(session.requests).toEqual(['fs.edit']);
  });

  it('reports a Machine refusal as a settled result', async () => {
    stubFence();

    const { connector } = fixture({
      answers: { 'fs.edit': { error: 'path_not_registered' } },
    });

    await expect(
      runTool(
        nativeEditTool,
        { path: 'machine://devl/srv/app/a.ts', oldText: 'a', newText: 'b' },
        context(connector),
        5,
      ),
    ).resolves.toEqual({
      status: 'error',
      type: 'path_not_registered',
      message: PATH_NOT_REGISTERED_MESSAGE,
    });
  });

  it('reports an exhausted budget as a timed-out attempt', async () => {
    stubFence();

    const { connector } = fixture({
      answers: { 'fs.edit': { error: 'budget_exhausted' } },
    });

    await expect(
      runTool(
        nativeEditTool,
        { path: 'machine://devl/srv/app/a.ts', oldText: 'a', newText: 'b' },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'timed_out' });
  });

  it('replays a recorded attempt instead of repeating the effect', async () => {
    const prior = {
      status: 'error' as const,
      type: 'outcome_unknown',
      message: 'prior',
    };

    vi.spyOn(NativeFilesRepository.prototype, 'begin').mockResolvedValue(prior);
    const append = vi.spyOn(RunEventsRepository.prototype, 'append');
    const { connector } = fixture();
    await expect(
      runTool(
        nativeEditTool,
        { path: 'machine://devl/srv/app/a.ts', oldText: 'a', newText: 'b' },
        context(connector),
        5,
      ),
    ).resolves.toEqual(prior);
    expect(append).not.toHaveBeenCalled();
  });

  it('refuses an unconfigured Machine without opening a link', async () => {
    const { begin } = stubFence();
    const { peer, connector } = fixture();
    await expect(
      runTool(
        nativeEditTool,
        { path: 'machine://nope/srv/a.ts', oldText: 'a', newText: 'b' },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'machine_not_found' });
    expect(begin).not.toHaveBeenCalled();
    expect(peer.sessions).toHaveLength(0);
  });
});

/*
 * Command execution belongs to JobService, not the removed proc.bash RPC.
 * JobService result and settlement behavior is exercised at the registry seam
 * in jobs/bash-job-result.test.ts and chat-jobs.integration.test.ts. These tests
 * keep the Machine working-directory projection at the bash routing boundary.
 */
describe('Machine bash target routing', () => {
  it('keeps a selector-shaped suffix as literal Machine path text', () => {
    const { connector } = fixture();

    expect(
      bashTarget(context(connector), {
        command: 'pwd',
        cwd: 'machine://devl/srv/app:1-5',
      }),
    ).toMatchObject({
      target: 'machine',
      machine: {
        name: 'devl',
        path: '/srv/app:1-5',
        locator: 'machine://devl/srv/app%3A1-5',
      },
      input: { command: 'pwd', cwd: 'machine://devl/srv/app%3A1-5' },
    });
  });

  it.each([
    {
      label: 'a relative path',
      input: { command: 'pwd', cwd: 'packages/ui' },
      expectedPath: '/home/me/shop/packages/ui',
    },
    {
      label: 'an omitted path',
      input: { command: 'pwd' },
      expectedPath: '/home/me/shop',
    },
    {
      label: 'an absolute path',
      input: { command: 'pwd', cwd: '/home/me/shop/src' },
      expectedPath: '/home/me/shop/src',
    },
  ])(
    'resolves $label inside the Machine Workspace',
    ({ input, expectedPath }) => {
      const { connector } = fixture();

      const routed = bashTarget(
        context(connector, {
          workspaceRoot: createWorkspaceRootCell('machine://devl/home/me/shop'),
        }),
        input,
      );

      expect(routed).toMatchObject({
        target: 'machine',
        machine: {
          name: 'devl',
          path: expectedPath,
          locator: `machine://devl${expectedPath}`,
        },
        input: { cwd: `machine://devl${expectedPath}` },
      });
    },
  );

  it('preserves the declared environment in the routed job input', () => {
    const { connector } = fixture();

    expect(
      bashTarget(context(connector), {
        command: 'env',
        cwd: 'machine://devl/srv/app',
        env: { BASH_TEST_ADDITION: 'declared-value' },
      }),
    ).toMatchObject({
      target: 'machine',
      input: {
        command: 'env',
        cwd: 'machine://devl/srv/app',
        env: { BASH_TEST_ADDITION: 'declared-value' },
      },
    });
  });

  it.each([
    {
      label: 'a Machine listing without a path',
      context: (connector: MachineConnector) => context(connector),
      cwd: 'machine://devl',
    },
    {
      label: 'a local path without a current Machine',
      context: (connector: MachineConnector) =>
        context(connector, {
          machines: undefined,
          localMachine: undefined,
          defaultMachine: undefined,
        }),
      cwd: '/tmp',
    },
  ])(
    'refuses $label before creating a job',
    ({ context: makeContext, cwd }) => {
      const { connector } = fixture();

      expect(
        bashTarget(makeContext(connector), { command: 'pwd', cwd }),
      ).toMatchObject({ status: 'error', type: 'invalid_path' });
    },
  );
});

describe('Machine permission matching', () => {
  afterEach(() => vi.restoreAllMocks());

  it('refuses an encoded spelling that a reject names in decoded text', async () => {
    const { peer, connector } = fixture();

    const policy = compileToolPermissionMap(
      {
        read: {
          allow: true,
          reject: [
            { field: 'path', regex: '^machine://devl/home/me/\\.ssh(?:/|$)' },
          ],
        },
      },
      'machine-reject',
    );

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://devl/home/me/%2Essh/id_ed25519' },
        context(connector, { permissionPolicy: policy }),
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'permission_denied' });
    expect(peer.sessions).toHaveLength(0);
  });

  it('does not admit a mapped bare path through a local allow', async () => {
    const { peer, connector } = fixture();

    const policy = compileToolPermissionMap(
      { read: { allow: [{ field: 'path', regex: '^/home/me/' }] } },
      'local-allow',
    );

    await expect(
      runTool(
        nativeReadTool,
        { path: '/home/me/notes.md' },
        context(connector, {
          permissionPolicy: policy,
          workspaceRoot: createWorkspaceRootCell('machine://devl/home/me/shop'),
        }),
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'permission_denied' });
    expect(peer.sessions).toHaveLength(0);
  });

  it('refuses a Machine another Machine rule does not admit', async () => {
    const { peer, connector } = fixture();

    const policy = compileToolPermissionMap(
      {
        read: { allow: [{ field: 'path', regex: '^machine://devl/home/me/' }] },
      },
      'machine-scoped',
    );

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://gpu/home/me/notes.md' },
        context(connector, { permissionPolicy: policy }),
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'permission_denied' });
    expect(peer.sessions).toHaveLength(0);
  });

  it('matches a read without its selector', async () => {
    const { connector } = fixture({
      answers: { 'fs.read': { value: READ_FILE } },
    });

    const policy = compileToolPermissionMap(
      {
        read: {
          allow: [
            { field: 'path', regex: '^machine://devl/srv/app/README\\.md$' },
          ],
        },
      },
      'selector-free',
    );

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://devl/srv/app/README.md:1-5' },
        context(connector, { permissionPolicy: policy }),
        5,
      ),
    ).resolves.toMatchObject({ status: 'success' });
  });

  it('matches a Machine bash cwd as its canonical locator', async () => {
    const { connector } = fixture();
    const toolContext = context(connector);

    const bashJobs = new BashJobRegistry(
      toolContext.tenantDb,
      connector,
      { config: BUILT_IN_DEFAULTS },
      new BashJobRegistryRunStageService(
        toolContext.tenantDb,
        { config: BUILT_IN_DEFAULTS },
        { startOnSettlement: () => Promise.resolve(undefined) },
        { wakeForChatInTransaction: () => Promise.resolve(false) },
      ),
    );

    const executeJob = vi.spyOn(bashJobs, 'run').mockResolvedValue({
      status: 'success',
      exitCode: 0,
      stdout: '',
      stderr: '',
    });

    const policy = compileToolPermissionMap(
      {
        bash: { allow: [{ field: 'cwd', literal: 'machine://devl/srv/app' }] },
      },
      'machine-bash',
    );

    await expect(
      runTool(
        bashTool,
        { command: 'pwd', cwd: 'MACHINE://DEVL/srv/app' },
        { ...toolContext, bashJobs, permissionPolicy: policy },
        5,
      ),
    ).resolves.toMatchObject({ status: 'success' });
    await expect(
      runTool(
        bashTool,
        { command: 'pwd', cwd: 'machine://devl/srv/other' },
        { ...toolContext, bashJobs, permissionPolicy: policy },
        5,
      ),
    ).resolves.toMatchObject({ status: 'error', type: 'permission_denied' });
    expect(executeJob).toHaveBeenCalledOnce();
  });
});

describe('Machine result canonicalization', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps the requested locator when the daemon reports a foreign path', async () => {
    const { connector } = fixture({
      answers: {
        'fs.read': {
          value: {
            status: 'success',
            kind: 'file',
            path: 'machine://abcd//srv/x.ts',
            realPath: 'machine://abcd//srv/x.ts',
            content: 'body',
            truncated: false,
          },
        },
      },
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/app/a.ts' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      path: 'machine://devl/srv/app/a.ts',
    });
  });

  it('reports the path the daemon resolved, not the requested one', async () => {
    const { connector } = fixture({
      answers: {
        'fs.read': {
          value: {
            status: 'success',
            kind: 'file',
            path: 'machine://devl/srv/app/real.md',
            content: 'body',
            truncated: false,
          },
        },
      },
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/app/link.md' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      path: 'machine://devl/srv/app/real.md',
    });
    expect('realPath' in result).toBe(false);
  });

  it('never rewrites the content of a file read', async () => {
    const { connector } = fixture({
      answers: {
        'fs.read': {
          value: {
            status: 'success',
            kind: 'file',
            path: 'machine://devl/srv/a#b.md',
            content: 'machine://devl/srv/a#b.md holds the body',
            truncated: false,
          },
        },
      },
    });

    const result = await runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/a%23b.md' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      path: 'machine://devl/srv/a%23b.md',
      content: 'machine://devl/srv/a#b.md holds the body',
    });
  });
});

describe('Machine listing rendering', () => {
  afterEach(() => vi.restoreAllMocks());

  it('treats a malformed locator as an unknown scheme when the feature is absent', async () => {
    const connector = new MachineConnector({
      machines: undefined,
      hubVersion: '9.9.9',
      bindIdentity: () => Promise.resolve('match'),
    });

    await expect(
      executeMachineNative(
        context(connector),
        { operation: 'read', input: { path: 'machine://Dev_L/etc/hostname' } },
        'machine://Dev_L/etc/hostname',
      ),
    ).resolves.toEqual({
      status: 'error',
      type: 'invalid_path',
      message: 'This path scheme is not available.',
    });
  });

  it('says so when no Machine is configured', async () => {
    const connector = new MachineConnector({
      machines: {
        ssh: { knownHostsFile: '/etc/llame/machine_known_hosts' },
        hosts: {},
      },
      hubVersion: '9.9.9',
      bindIdentity: () => Promise.resolve('match'),
    });

    await expect(
      runTool(nativeReadTool, { path: 'machine://' }, context(connector), 5),
    ).resolves.toEqual({
      status: 'success',
      kind: 'directory',
      path: 'machine://',
      content: '(no Machines configured)',
      truncated: false,
    });
  });

  it('renders a root the locator grammar cannot encode', async () => {
    const { connector } = fixture({
      answers: {
        'paths.list': {
          value: {
            paths: [
              { path: '/srv/nu\u0000ll', recursive: true },
              { path: '/srv/trailing\u0000/', recursive: true },
            ],
            instructionFile: null,
          },
        },
      },
    });

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://devl' },
        context(connector),
        5,
      ),
    ).resolves.toEqual({
      status: 'success',
      kind: 'directory',
      path: 'machine://devl',
      content:
        '- machine://devl/srv/nu\u0000ll/\n- machine://devl/srv/trailing\u0000/',
      truncated: false,
    });
  });

  it('reports an offline Machine with no failure reason', async () => {
    const { connector } = fixture();

    const statuses: ReadonlyArray<MachineStatusView> = [
      {
        name: 'devl',
        status: 'online',
        lastSeenAt: '2026-10-18T00:00:00.000Z',
        failureReason: null,
        hubProtocolVersion: 1,
        daemonProtocolVersion: 1,
        daemonVersion: '1.0.0',
        facts: null,
        factsCapturedAt: null,
        roots: ['/srv/app'],
      },
      {
        name: 'gpu',
        status: 'offline',
        lastSeenAt: null,
        failureReason: null,
        hubProtocolVersion: 1,
        daemonProtocolVersion: null,
        daemonVersion: null,
        facts: null,
        factsCapturedAt: null,
        roots: [],
      },
    ];

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://' },
        context(connector, {
          machineStatus: { list: () => Promise.resolve(statuses) },
        }),
        5,
      ),
    ).resolves.toMatchObject({
      content: '- machine://devl (online)\n- machine://gpu (offline)',
    });
  });

  it('names the listing refusal a mutation of either form earns', async () => {
    const { connector } = fixture();

    for (const path of ['machine://', 'machine://devl']) {
      await expect(
        runTool(nativeWriteTool, { path, content: 'x' }, context(connector), 5),
      ).resolves.toEqual({
        status: 'error',
        type: 'unsupported_operation',
        message:
          'A Machine listing is read-only; edit and write cannot target it.',
      });
    }
  });

  it('names the selector refusal a mutation earns', async () => {
    const { connector } = fixture();
    await expect(
      runTool(
        nativeEditTool,
        { path: 'machine://devl/srv/app/a.ts:1-2', oldText: 'a', newText: 'b' },
        context(connector),
        5,
      ),
    ).resolves.toEqual({
      status: 'error',
      type: 'invalid_selector',
      message: 'A line selector cannot be used with edit or write.',
    });
  });
});

describe('Machine request cancellation', () => {
  afterEach(() => vi.restoreAllMocks());

  it('carries the call signal on a roots read', async () => {
    const { connector } = fixture({
      answers: {
        'paths.list': {
          value: {
            paths: [{ path: '/srv/app', recursive: true }],
            instructionFile: null,
          },
        },
      },
    });

    const controller = new AbortController();
    controller.abort();
    await expect(
      executeMachineNative(
        context(connector, { abortSignal: controller.signal }),
        { operation: 'read', input: { path: 'machine://devl' } },
        'machine://devl',
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('carries the call signal on a file read', async () => {
    const { connector } = fixture({
      answers: { 'fs.read': { value: READ_FILE } },
    });

    const controller = new AbortController();
    controller.abort();
    await expect(
      executeMachineNative(
        context(connector, { abortSignal: controller.signal }),
        { operation: 'read', input: { path: 'machine://devl/srv/app/a.ts' } },
        'machine://devl/srv/app/a.ts',
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('carries the call signal on an edit', async () => {
    stubFence();
    const request = vi.spyOn(MachineConnector.prototype, 'request');

    const { connector } = fixture({
      answers: {
        'fs.edit': {
          value: {
            status: 'success',
            operation: 'edit',
            path: 'machine://devl/srv/app/a.ts',
            replacements: 1,
            content: '1: new\n',
            shownRange: { startLine: 1, endLine: 1 },
            truncated: false,
            lineCount: 1,
            display: { startLine: 1 },
          },
        },
      },
    });

    const controller = new AbortController();
    await executeMachineNative(
      context(connector, { abortSignal: controller.signal }),
      {
        operation: 'edit',
        input: {
          path: 'machine://devl/srv/app/a.ts',
          oldText: 'a',
          newText: 'b',
        },
      },
      'machine://devl/srv/app/a.ts',
    );
    expect(request).toHaveBeenCalledWith('devl', 'fs.edit', expect.anything(), {
      signal: controller.signal,
    });
  });

  it('carries the call signal on a write', async () => {
    stubFence();
    const request = vi.spyOn(MachineConnector.prototype, 'request');

    const { connector } = fixture({
      answers: {
        'fs.write': {
          value: {
            status: 'success',
            operation: 'write',
            path: 'machine://devl/srv/app/new.txt',
            created: true,
            lineCount: 1,
          },
        },
      },
    });

    const controller = new AbortController();
    await executeMachineNative(
      context(connector, { abortSignal: controller.signal }),
      {
        operation: 'write',
        input: { path: 'machine://devl/srv/app/new.txt', content: 'x' },
      },
      'machine://devl/srv/app/new.txt',
    );
    expect(request).toHaveBeenCalledWith(
      'devl',
      'fs.write',
      expect.anything(),
      { signal: controller.signal },
    );
  });

  it('carries the call signal on the media stream', async () => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32, 7),
    ]);

    const { peer, connector } = fixture({
      answers: {
        'fs.read': {
          value: { status: 'error', type: 'invalid_utf8', message: 'no' },
        },
        'fs.bytes': { hold: true },
      },
    });

    const openChannel = vi.spyOn(MachineConnector.prototype, 'openChannel');
    const controller = new AbortController();

    const call = executeMachineNative(
      context(connector, {
        media: mediaStore().store,
        abortSignal: controller.signal,
      }),
      { operation: 'read', input: { path: 'machine://devl/srv/shot.png' } },
      'machine://devl/srv/shot.png',
    );

    const session = await peer.session(0);
    await session.awaitRequests(2);
    await flushMicrotasks();
    expect(openChannel).toHaveBeenCalledWith(
      'devl',
      'fs.bytes',
      expect.anything(),
      { signal: controller.signal },
    );
    sendChunks(session, bytes);
    session.release('fs.bytes', {
      size: bytes.byteLength,
      mediaType: 'image/png',
    });
    await expect(call).resolves.toMatchObject({ status: 'success' });
  });
});

describe('Machine media stream hygiene', () => {
  afterEach(() => vi.restoreAllMocks());

  const PNG = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(32, 7),
  ]);

  it('never opens the media stream for a refusal that is not invalid_utf8', async () => {
    const { peer, connector } = fixture({
      answers: {
        'fs.read': {
          value: {
            status: 'error',
            type: 'not_found',
            message: 'no such file',
          },
        },
      },
    });

    await expect(
      runTool(
        nativeReadTool,
        { path: 'machine://devl/srv/missing.png' },
        context(connector, { media: mediaStore().store }),
        5,
      ),
    ).resolves.toEqual({
      status: 'error',
      type: 'not_found',
      message: 'no such file',
    });
    const session = await peer.session(0);
    expect(session.requests).toEqual(['fs.read']);
  });

  it('rethrows a media preparation failure that is not a file refusal', async () => {
    const { peer, connector } = fixture({
      answers: {
        'fs.read': {
          value: { status: 'error', type: 'invalid_utf8', message: 'no' },
        },
        'fs.bytes': { hold: true },
      },
    });

    const store: ToolMediaStore = {
      readMedia: () => () => Promise.reject(new Error('boom')),
      findMedia: () => Promise.resolve(undefined),
    };

    const call = executeMachineNative(
      context(connector, { media: store }),
      { operation: 'read', input: { path: 'machine://devl/srv/shot.png' } },
      'machine://devl/srv/shot.png',
    );

    const session = await peer.session(0);
    await session.awaitRequests(2);
    await flushMicrotasks();
    sendChunks(session, PNG);
    session.release('fs.bytes', {
      size: PNG.byteLength,
      mediaType: 'image/png',
    });
    await expect(call).rejects.toThrow('boom');
  });

  it('ignores a notification that is not a bytes chunk', async () => {
    const { peer, connector } = fixture({
      answers: {
        'fs.read': {
          value: { status: 'error', type: 'invalid_utf8', message: 'no' },
        },
        'fs.bytes': { hold: true },
      },
    });

    const { store, handed } = mediaStore();

    const call = runTool(
      nativeReadTool,
      { path: 'machine://devl/srv/shot.png' },
      context(connector, { media: store }),
      5,
    );

    const session = await peer.session(0);
    await session.awaitRequests(2);
    await flushMicrotasks();
    session.notify('fs.bytes', 'progress', {
      seq: 1,
      data: PNG.toString('base64'),
    });
    sendChunks(session, PNG);
    session.release('fs.bytes', {
      size: PNG.byteLength,
      mediaType: 'image/png',
    });
    await expect(call).resolves.toMatchObject({ status: 'success' });
    expect(handed[0]?.bytes.equals(PNG)).toBe(true);
  });

  it('closes the byte stream when the result settles', async () => {
    const { peer, connector } = fixture({
      answers: {
        'fs.read': {
          value: { status: 'error', type: 'invalid_utf8', message: 'no' },
        },
        'fs.bytes': { hold: true },
      },
    });

    const openChannel = vi.spyOn(MachineConnector.prototype, 'openChannel');

    const call = executeMachineNative(
      context(connector, { media: mediaStore().store }),
      { operation: 'read', input: { path: 'machine://devl/srv/shot.png' } },
      'machine://devl/srv/shot.png',
    );

    const session = await peer.session(0);
    await session.awaitRequests(2);
    await flushMicrotasks();
    sendChunks(session, PNG);
    session.release(
      'fs.bytes',
      { size: PNG.byteLength, mediaType: 'image/png' },
      true,
    );
    await expect(call).resolves.toMatchObject({ status: 'success' });
    await expect(openChannel.mock.results[0]?.value).resolves.toMatchObject({
      channel: { closed: true },
    });
  });
});

describe('Machine mutation addressing and results', () => {
  afterEach(() => vi.restoreAllMocks());

  it('refuses a mutation of an unconfigured Machine before asking for a Run identity', async () => {
    const { peer, connector } = fixture();
    await expect(
      runTool(
        nativeWriteTool,
        { path: 'machine://nope/srv/a.ts', content: 'x' },
        context(connector, { runId: undefined }),
        5,
      ),
    ).resolves.toMatchObject({
      status: 'error',
      type: 'machine_not_found',
    });
    expect(peer.sessions).toHaveLength(0);
  });

  it('sends no replace flag unless the call replaces', async () => {
    stubFence();

    const { peer, connector } = fixture({
      answers: {
        'fs.write': {
          value: {
            status: 'success',
            operation: 'write',
            path: 'machine://devl/srv/app/new.txt',
            created: true,
            lineCount: 1,
          },
        },
      },
    });

    await runTool(
      nativeWriteTool,
      { path: 'machine://devl/srv/app/new.txt', content: 'x' },
      context(connector),
      5,
    );
    const session = await peer.session(0);
    expect(session.calls.at(-1)?.params).toEqual({
      envelope: {
        runId: 'run',
        attemptId: 'attempt-1',
        toolCallId: 'call',
        deliverySeq: 1,
        budgetMs: 5000,
      },
      executionPathAck: {
        epoch: 'test-epoch',
        evidenceId: 'test-evidence',
      },
      path: '/srv/app/new.txt',
      options: { displayPrefix: 'machine://devl' },
      content: 'x',
    });
  });

  it('sends the replace flag when the call replaces', async () => {
    stubFence();

    const { peer, connector } = fixture({
      answers: {
        'fs.write': {
          value: {
            status: 'success',
            operation: 'write',
            path: 'machine://devl/srv/app/existing.txt',
            replaced: true,
            lineCount: 1,
          },
        },
      },
    });

    await expect(
      runTool(
        nativeWriteTool,
        {
          path: 'machine://devl/srv/app/existing.txt',
          content: 'x',
          replace: true,
        },
        context(connector),
        5,
      ),
    ).resolves.toMatchObject({ status: 'success', replaced: true });
    const session = await peer.session(0);
    expect(session.calls.at(-1)?.params).toMatchObject({
      path: '/srv/app/existing.txt',
      replace: true,
    });
  });

  it('reports neither created nor replaced for an edit', async () => {
    stubFence();

    const { connector } = fixture({
      answers: {
        'fs.edit': {
          value: {
            status: 'success',
            operation: 'edit',
            path: 'machine://devl/srv/app/a.ts',
            replacements: 1,
            content: '1: new\n',
            shownRange: { startLine: 1, endLine: 1 },
            truncated: false,
            lineCount: 1,
            display: { startLine: 1 },
          },
        },
      },
    });

    const result = await runTool(
      nativeEditTool,
      { path: 'machine://devl/srv/app/a.ts', oldText: 'a', newText: 'b' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({ status: 'success' });
    expect('created' in result).toBe(false);
    expect('replaced' in result).toBe(false);
  });

  it('stores an edit answer whose display names only the start line with the call text', async () => {
    stubFence();

    const { connector } = fixture({
      answers: {
        'fs.edit': {
          value: {
            status: 'success',
            operation: 'edit',
            path: 'machine://devl/srv/app/a.ts',
            replacements: 1,
            diff: '@@ replacement at line 1 @@\n-old\n+changed\n',
            content: '1: changed\n2: tail\n',
            shownRange: { startLine: 1, endLine: 2 },
            truncated: false,
            lineCount: 2,
            display: { startLine: 1 },
          },
        },
      },
    });

    const result = await runTool(
      nativeEditTool,
      {
        path: 'machine://devl/srv/app/a.ts',
        oldText: 'old',
        newText: 'changed',
      },
      context(connector),
      5,
    );

    expect(result).toEqual({
      status: 'success',
      operation: 'edit',
      path: 'machine://devl/srv/app/a.ts',
      replacements: 1,
      content: '1: changed\n2: tail\n',
      shownRange: { startLine: 1, endLine: 2 },
      truncated: false,
      lineCount: 2,
      display: { startLine: 1, oldText: 'old', newText: 'changed' },
    });
    // The display data is the current shape, so the legacy `diff` has no
    // reader and is dropped even when the daemon echoed one.
    expect(result).not.toHaveProperty('diff');
  });

  it("takes an edit's display text from the call, not a daemon's echo", async () => {
    stubFence();

    const { connector } = fixture({
      answers: {
        'fs.edit': {
          value: {
            status: 'success',
            operation: 'edit',
            path: 'machine://devl/srv/app/a.ts',
            replacements: 1,
            content: '3: new\n',
            shownRange: { startLine: 3, endLine: 3 },
            truncated: false,
            lineCount: 3,
            display: { startLine: 3, oldText: 'stale', newText: 'echoed' },
          },
        },
      },
    });

    const result = await runTool(
      nativeEditTool,
      { path: 'machine://devl/srv/app/a.ts', oldText: 'old', newText: 'new' },
      context(connector),
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      display: { startLine: 3, oldText: 'old', newText: 'new' },
    });
  });

  it("forwards an old daemon's edit content, shownRange, and diff", async () => {
    stubFence();

    const { connector } = fixture({
      answers: {
        'fs.edit': {
          value: {
            status: 'success',
            operation: 'edit',
            path: 'machine://devl/srv/app/a.ts',
            diff: '@@ replacement at line 1 @@\n-old\n+new\n',
            content: '1: new\n',
            shownRange: { startLine: 1, endLine: 1 },
            truncated: false,
          },
        },
      },
    });

    const result = await runTool(
      nativeEditTool,
      { path: 'machine://devl/srv/app/a.ts', oldText: 'old', newText: 'new' },
      context(connector),
      5,
    );

    expect(result).toEqual({
      status: 'success',
      operation: 'edit',
      path: 'machine://devl/srv/app/a.ts',
      diff: '@@ replacement at line 1 @@\n-old\n+new\n',
      content: '1: new\n',
      shownRange: { startLine: 1, endLine: 1 },
      truncated: false,
    });
    expect(result).not.toHaveProperty('display');
  });

  it("forwards an old daemon's write status only and drops its content and diff", async () => {
    stubFence();

    const { connector } = fixture({
      answers: {
        'fs.write': {
          value: {
            status: 'success',
            operation: 'write',
            path: 'machine://devl/srv/app/new.txt',
            created: true,
            diff: '',
            content: '1: x\n',
            shownRange: { startLine: 1, endLine: 1 },
            truncated: false,
          },
        },
      },
    });

    const result = await runTool(
      nativeWriteTool,
      { path: 'machine://devl/srv/app/new.txt', content: 'x\n' },
      context(connector),
      5,
    );

    expect(result).toEqual({
      status: 'success',
      operation: 'write',
      path: 'machine://devl/srv/app/new.txt',
      created: true,
    });
    // A write stores no content, region, or cut marker: an old daemon's
    // fields belong to the edit form and would contradict the write contract.
    expect(result).not.toHaveProperty('content');
    expect(result).not.toHaveProperty('shownRange');
    expect(result).not.toHaveProperty('truncated');
    expect(result).not.toHaveProperty('diff');
  });

  it('passes a mutation refusal through unchanged', async () => {
    stubFence();

    const { connector } = fixture({
      answers: {
        'fs.write': {
          value: {
            status: 'error',
            type: 'not_found',
            message: 'No such file.',
          },
        },
      },
    });

    await expect(
      runTool(
        nativeWriteTool,
        { path: 'machine://devl/srv/app/a.ts', content: 'x' },
        context(connector),
        5,
      ),
    ).resolves.toEqual({
      status: 'error',
      type: 'not_found',
      message: 'No such file.',
    });
  });

  it('refuses a mutation answer whose status is not a success', async () => {
    stubFence();

    const { connector } = fixture({
      answers: {
        'fs.write': {
          value: {
            status: 'error',
            operation: 'write',
            path: 'machine://devl/srv/app/a.ts',
            lineCount: 1,
          },
        },
      },
    });

    await expect(
      runTool(
        nativeWriteTool,
        { path: 'machine://devl/srv/app/a.ts', content: 'x' },
        context(connector),
        5,
      ),
    ).resolves.toEqual({
      status: 'error',
      type: 'machine_protocol_error',
      message: 'The Machine "devl" answered an unusable result.',
    });
  });

  it('drops a malformed optional mutation field instead of failing the answer', async () => {
    stubFence();

    const { connector } = fixture({
      answers: {
        'fs.edit': {
          value: {
            status: 'success',
            operation: 'edit',
            path: 'machine://devl/srv/app/a.ts',
            content: 3,
            shownRange: 'a',
            lineCount: 'many',
            display: { startLine: 'x' },
          },
        },
      },
    });

    await expect(
      runTool(
        nativeEditTool,
        { path: 'machine://devl/srv/app/a.ts', oldText: 'old', newText: 'new' },
        context(connector),
        5,
      ),
    ).resolves.toEqual({
      status: 'success',
      operation: 'edit',
      path: 'machine://devl/srv/app/a.ts',
    });
  });
});
