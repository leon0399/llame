/**
 * The local Machine link end to end (host-as-machine design D4/D12): the real
 * `llame-machine` binary spawned as a child through
 * `createLocalChildTransportFactory`, with a temporary configuration directory
 * whose root the binary's own `paths add --recursive` registered. The same session,
 * version check, and file reads the SSH suite exercises, minus the network.
 *
 * The child's environment is the contract under test: the worker's own
 * variables (a secret in this suite) must not reach it, while its
 * configuration directory must.
 */

import { createMCPClient } from '@ai-sdk/mcp';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JobState,
  OutputStream,
  PROTOCOL_VERSION,
  type JsonValue,
  type MachineMethod,
  type MachineMethodParams,
} from '@workspace/machine-protocol';
import { isRecord, isString } from '@workspace/runtime-safety';

import { MACHINE_BINARY, stopLocalDaemon } from '../testing/local-daemon';
import { createLocalChildTransportFactory } from './local-child-transport';
import { MachineConnector } from './machine-connector.service';
import { readFsReadResult } from './machine-results';
import { MachineTransport } from './machine-mcp-transport';
import { MachineSession } from './machine-session';

const MCP_FIXTURE = join(__dirname, '../mcp/mcp-stdio-test-fixture.mjs');
const HUB_VERSION = '0.0.0-local-child-test';

const NAME = 'host-a';
const NOTES = 'hello from the host\n';
const ENVELOPE = { budgetMs: 60_000 };

async function waitForProcessExit(pid: number): Promise<void> {
  // This is a real child process; fake timers cannot advance its exit.
  const deadline = Date.now() + 2000;

  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }

    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 20);
    await promise;
  }

  throw new Error(
    `MCP fixture process ${pid} did not exit after its channel closed.`,
  );
}

describe('the local Machine link (host-as-machine)', () => {
  let configDir: string;
  let stateDir: string;
  let root: string;
  let serverPidFile: string;
  beforeAll(() => {
    configDir = mkdtempSync(join(tmpdir(), 'llame-local-machine-config-'));
    stateDir = mkdtempSync(join(tmpdir(), 'llame-local-machine-state-'));
    root = realpathSync(
      mkdtempSync(join(tmpdir(), 'llame-local-machine-root-')),
    );
    writeFileSync(join(root, 'notes.txt'), NOTES);
    serverPidFile = join(root, 'mcp-server.pid');

    const fixtureConfig = JSON.stringify({
      pidFile: serverPidFile,
      tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
    });

    writeFileSync(
      join(root, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          fixture: {
            command: process.execPath,
            args: [MCP_FIXTURE],
            env: { MCP_FIXTURE: fixtureConfig },
          },
        },
      }),
    );
    // Register the root with the daemon's own command, exactly as the dev
    // helper and an operator do.
    execFileSync(MACHINE_BINARY, ['paths', 'add', root, '--recursive'], {
      env: {
        ...process.env,
        LLAME_MACHINE_CONFIG_DIR: configDir,
        LLAME_MACHINE_STATE_DIR: stateDir,
      },
      stdio: 'pipe',
    });
  });

  afterAll(() => {
    try {
      stopLocalDaemon(stateDir);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(configDir, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  /** One local session whose environment can be overridden per test. */
  function connect(_overrides: NodeJS.ProcessEnv = {}): MachineSession {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LLAME_MACHINE_CONFIG_DIR: configDir,
      LLAME_MACHINE_STATE_DIR: stateDir,
    };

    const factory = createLocalChildTransportFactory({
      command: MACHINE_BINARY,
      env,
    });

    const session = new MachineSession({
      name: NAME,
      transport: factory.open({ name: NAME }),
      hubVersion: HUB_VERSION,
      handshakeTimeoutMs: 30_000,
    });

    return session;
  }

  async function request<M extends MachineMethod>(
    session: MachineSession,
    method: M,
    params: MachineMethodParams[M],
  ): Promise<JsonValue> {
    return session.request({ method, params });
  }

  it('handshakes with an instance id, the protocol version, and the registered root', async () => {
    const session = connect();

    try {
      const hello = await session.ready();
      expect(hello.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(hello.instanceId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      );
      expect(hello.roots).toEqual([root]);
      expect(hello.facts.rootDisks.map((disk) => disk.root)).toEqual([root]);
    } finally {
      session.close();
    }
  });

  it('reads a file through the same fs.read method a remote Machine answers', async () => {
    const session = connect();

    try {
      await session.ready();

      const answer = await request(session, 'fs.read', {
        path: join(root, 'notes.txt'),
        options: { displayPrefix: `machine://${NAME}` },
        envelope: ENVELOPE,
      });

      const read = readFsReadResult(answer);

      if (
        read === undefined ||
        read.status !== 'success' ||
        !('kind' in read)
      ) {
        throw new Error(
          `fs.read did not answer a file: ${JSON.stringify(answer)}`,
        );
      }

      expect(read.kind).toBe('file');
      // The read renders numbered lines, so the text is a substring.
      expect(read.kind === 'file' ? read.content : '').toContain(NOTES.trim());
    } finally {
      session.close();
    }
  });

  it('starts the child without the worker’s secrets', async () => {
    const session = connect({
      POSTGRES_URL: 'postgres://secret@db/llame',
      SENTRY_AUTH_TOKEN: 'release-token',
      SENTRY_DSN: 'https://example.invalid/42',
      SENTRY_ENVIRONMENT: 'test',
      SENTRY_RELEASE: 'test-release',
    });

    try {
      await session.ready();

      // JobService runs under the managed base environment of the DAEMON:
      // anything it prints came through the daemon's own process environment
      // (or the managed allowlist on top of it), so a leaked worker variable
      // would show up here.
      const text = await runMachineJob(session, 'env', root);

      expect(text).toContain('PATH=');
      expect(text).not.toContain('POSTGRES_URL');
      expect(text).not.toContain('postgres://secret@db/llame');
      expect(text).not.toContain('SENTRY_AUTH_TOKEN');
      expect(text).not.toContain('release-token');
      expect(text).not.toContain('SENTRY_DSN');
      expect(text).not.toContain('SENTRY_ENVIRONMENT');
      expect(text).not.toContain('SENTRY_RELEASE');
    } finally {
      session.close();
    }
  });

  async function runMachineJob(
    session: MachineSession,
    command: string,
    cwd: string,
  ): Promise<string> {
    const registration = await session.clients.machine.registerExecutionPathUse(
      {
        useId: randomBytes(16).toString('hex'),
        path: cwd,
        fileOperation: false,
      },
      session.callOptions(),
    );

    if (registration.result.case !== 'ack')
      throw new Error('job cwd registration failed');

    const jobId = randomBytes(16).toString('hex');

    const created = await session.clients.jobs.createJob(
      {
        jobId,
        owner: 'owner-a',
        command,
        cwd,
        executionPathUse: registration.result.value,
      },
      session.callOptions(),
    );

    if (created.result.case !== 'job') throw new Error('job creation failed');

    for await (const response of session.clients.jobs.watchJobs(
      {},
      session.callOptions(),
    )) {
      if (
        response.event.case === 'job' &&
        response.event.value.id === jobId &&
        response.event.value.state !== JobState.RUNNING
      )
        break;
    }

    const chunks: Array<Buffer> = [];

    for await (const chunk of session.clients.jobs.readOutput(
      {
        jobId,
        owner: 'owner-a',
        stream: OutputStream.STDOUT,
        offset: 0n,
        limit: 0n,
      },
      session.callOptions(),
    ))
      chunks.push(Buffer.from(chunk.data));

    await session.clients.machine.releaseExecutionPathUse(
      { ack: registration.result.value },
      session.callOptions(),
    );
    await session.clients.jobs.deleteJob(
      { requestId: jobId, jobId, owner: 'owner-a' },
      session.callOptions(),
    );

    return Buffer.concat(chunks).toString('utf8');
  }

  it('streams media and refuses arbitrary bytes through the real daemon', async () => {
    const session = connect();

    const media = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/6fsAAAAASUVORK5CYII=',
      'base64',
    );

    const path = join(root, 'image.png');
    writeFileSync(path, media);

    try {
      await session.ready();
      const chunks: Array<Buffer> = [];

      const bytes = session.openChannel({
        method: 'fs.bytes',
        params: { path, envelope: ENVELOPE },
      });

      bytes.channel.onNotification((notification) => {
        if (notification.method !== 'bytes' || !isRecord(notification.params))
          return;

        if (isString(notification.params['data']))
          chunks.push(Buffer.from(notification.params['data'], 'base64'));
      });

      await expect(bytes.result).resolves.toEqual({
        size: media.byteLength,
        mediaType: 'image/png',
      });
      expect(Buffer.concat(chunks)).toEqual(media);
      bytes.channel.close();

      const arbitraryChunks: Array<Buffer> = [];

      const arbitrary = session.openChannel({
        method: 'fs.bytes',
        params: { path: join(root, 'notes.txt'), envelope: ENVELOPE },
      });

      arbitrary.channel.onNotification((notification) => {
        if (
          notification.method !== 'bytes' ||
          !isRecord(notification.params) ||
          !isString(notification.params['data'])
        ) {
          return;
        }

        arbitraryChunks.push(
          Buffer.from(notification.params['data'], 'base64'),
        );
      });

      await expect(arbitrary.result).resolves.toMatchObject({
        status: 'error',
        type: 'unsupported_media_type',
      });
      expect(arbitraryChunks).toEqual([]);
      arbitrary.channel.close();
    } finally {
      session.close();
    }
  });

  it('lists and opens MCP bidirectionally, then stops the server when closed', async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LLAME_MACHINE_CONFIG_DIR: configDir,
      LLAME_MACHINE_STATE_DIR: stateDir,
    };

    const factory = createLocalChildTransportFactory({
      command: MACHINE_BINARY,
      env,
    });

    const connector = new MachineConnector({
      machines: { local: NAME, hosts: { [NAME]: {} } },
      hubVersion: HUB_VERSION,
      bindIdentity: () => Promise.resolve('bound'),
      transportFactory: factory,
    });

    const transport = new MachineTransport({
      connector,
      machine: NAME,
      root,
      server: 'fixture',
      kind: 'stdio',
      envelope: ENVELOPE,
    });

    const client = await createMCPClient({ transport, maxRetries: 0 });
    let pid: number | undefined;

    try {
      await expect(
        connector.request(NAME, 'mcp.servers', { root, envelope: ENVELOPE }),
      ).resolves.toMatchObject({
        servers: [{ name: 'fixture', state: 'available' }],
      });

      const listed = await client.listTools();
      expect(listed.tools).toMatchObject([{ name: 'echo' }]);
      pid = Number(readFileSync(serverPidFile, 'utf8'));
    } finally {
      await client.close();
      await transport.close();

      if (pid !== undefined) await waitForProcessExit(pid);
      connector.onModuleDestroy();
    }
  });
});
