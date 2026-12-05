import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
} from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { answerGitCall } from './machine-git-peer';

import {
  BYTES_NOTIFICATION,
  MachineProtocolError,
  type JsonValue,
} from '@workspace/machine-protocol';
import {
  createFile,
  editFile,
  readResolvedFile,
  replaceFile,
  statHostPath,
} from '@workspace/native-file-tools';
import { z } from 'zod';

import { MachineConnector } from '../machines/machine-connector.service';
import type { MachineTransportFactory } from '../machines/transport/machine-transport';
import { DEFAULT_LOCAL_MACHINE_NAME } from './local-machine';
import {
  createProtocolPeer,
  type PeerCall,
  type PeerSession,
  type ProtocolPeer,
  type ProtocolPeerOptions,
  wireJson,
} from './machine-protocol-peer';

export type MachineFilesSession = Pick<PeerSession, 'requests' | 'calls'>;

export type MachineFilesPeer = {
  readonly sessions: ReadonlyArray<MachineFilesSession>;
  session(index: number): Promise<MachineFilesSession>;
};

export type MachineFilesPeerOptions = Pick<
  ProtocolPeerOptions,
  'roots' | 'onNotification'
> & {
  readonly name?: string;
  readonly onRequest?: (method: string) => void;
};

export type MachineFilesConnector = MachineConnector & {
  readonly peer: MachineFilesPeer;
};

const displayOptionsSchema = z.object({
  displayPrefix: z.string().optional(),
  selector: z.string().optional(),
  reserveCodeUnits: z.number().optional(),
});

const pathParamsSchema = z.object({
  path: z.string(),
  options: displayOptionsSchema.optional(),
});

const editParamsSchema = pathParamsSchema.extend({
  oldText: z.string(),
  newText: z.string(),
});

const writeParamsSchema = pathParamsSchema.extend({
  content: z.string(),
  replace: z.boolean().optional(),
});

const bytesParamsSchema = z.object({ path: z.string() });

const serverParamsSchema = z.object({ root: z.string() });

const mcpConfigSchema = z.object({
  mcpServers: z.record(
    z.string(),
    z.object({ type: z.enum(['stdio', 'http']).optional() }),
  ),
});

type MachinePeerReadOptions = {
  displayPath: string;
  followSymlinks: true;
  selector?: string;
  reserveCodeUnits?: number;
};

function displayPath(
  params: z.infer<typeof pathParamsSchema>,
  path: string,
): string {
  const prefix = params.options?.displayPrefix;

  return prefix === undefined ? path : `${prefix}${path}`;
}

function isWithinRoots(path: string, roots: ReadonlyArray<string>): boolean {
  return roots.some((root) => {
    const rel = relative(root, path);

    return (
      rel === '' ||
      (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
    );
  });
}

async function guardedPath(
  path: string,
  roots: ReadonlyArray<string>,
): Promise<string | undefined> {
  let canonical: string;

  try {
    canonical = await realpath(path);
  } catch {
    canonical = resolve(path);
  }

  if (!isWithinRoots(canonical, roots)) return undefined;

  return path.endsWith(sep) && canonical !== sep
    ? `${canonical}${sep}`
    : canonical;
}

function failure(type: string, message: string): JsonValue {
  return { status: 'error', type, message };
}

function pathNotRegistered(): never {
  throw new MachineProtocolError(
    'path_not_registered',
    'The path is outside every root registered on this Machine.',
  );
}

async function answerStat(
  params: z.infer<typeof pathParamsSchema>,
): Promise<JsonValue> {
  const result = await statHostPath(params.path);
  let isLink = false;

  try {
    isLink = (await lstat(params.path)).isSymbolicLink();
  } catch {}

  if (result.kind === 'missing') return wireJson({ kind: result.kind, isLink });

  return wireJson({
    kind: result.kind,
    size: result.size,
    realPath: displayPath(params, result.canonicalPath),
    isLink,
  });
}

async function answerList(
  params: z.infer<typeof pathParamsSchema>,
): Promise<JsonValue> {
  const entries = await readdir(params.path, { withFileTypes: true });

  const sorted = entries.sort((left, right) =>
    left.name.localeCompare(right.name),
  );

  const limited = sorted.slice(0, 1000).map((entry) => ({
    name: entry.name,
    kind: entry.isDirectory()
      ? 'directory'
      : entry.isFile()
        ? 'file'
        : entry.isSymbolicLink()
          ? 'link'
          : 'other',
  }));

  return wireJson({
    entries: limited,
    totalCount: sorted.length,
    truncated: sorted.length > limited.length,
  });
}

async function answerRead(
  params: z.infer<typeof pathParamsSchema>,
): Promise<JsonValue> {
  const handle = await open(params.path, 'r').catch(() => undefined);

  if (handle !== undefined) {
    const signature = Buffer.alloc(12);

    try {
      const { bytesRead } = await handle.read(
        signature,
        0,
        signature.length,
        0,
      );

      const mediaType = byteMediaType(signature.subarray(0, bytesRead));

      if (mediaType !== 'application/octet-stream')
        return failure('invalid_utf8', 'The file contains binary media.');
    } finally {
      await handle.close();
    }
  }

  const readOptions: MachinePeerReadOptions = {
    displayPath: displayPath(params, params.path),
    followSymlinks: true,
  };

  if (params.options?.selector !== undefined)
    readOptions.selector = params.options.selector;

  if (params.options?.reserveCodeUnits !== undefined)
    readOptions.reserveCodeUnits = params.options.reserveCodeUnits;

  return wireJson(await readResolvedFile(params.path, readOptions));
}

async function answerEdit(
  params: z.infer<typeof editParamsSchema>,
): Promise<JsonValue> {
  const mutationOptions = {
    displayPath: displayPath(params, params.path),
    reserveCodeUnits: params.options?.reserveCodeUnits,
  };

  const result = await editFile(
    { path: params.path, oldText: params.oldText, newText: params.newText },
    undefined,
    mutationOptions,
  );

  return wireJson(result);
}

async function answerWrite(
  params: z.infer<typeof writeParamsSchema>,
): Promise<JsonValue> {
  const mutationOptions = {
    displayPath: displayPath(params, params.path),
    reserveCodeUnits: params.options?.reserveCodeUnits,
  };

  const input = { path: params.path, content: params.content };

  if (params.replace === true)
    return wireJson(await replaceFile(input, undefined, mutationOptions));

  await mkdir(dirname(params.path), { recursive: true });

  return wireJson(await createFile(input, undefined, mutationOptions));
}

function emptyGrepResult(): JsonValue {
  return wireJson({
    ok: true,
    results: [],
    complete: true,
    warnings: [],
    consumed: { files: 0, entries: 0, bytes: 0 },
    progressed: true,
  });
}

async function answerFileMethod(
  call: PeerCall,
  params: z.infer<typeof pathParamsSchema>,
): Promise<JsonValue> {
  try {
    if (call.method === 'fs.stat') return await answerStat(params);

    if (call.method === 'fs.list') return await answerList(params);

    if (call.method === 'fs.read') return await answerRead(params);

    if (call.method === 'fs.grep') return emptyGrepResult();

    if (call.method === 'fs.edit') {
      const parsed = editParamsSchema.safeParse(call.params);

      if (!parsed.success)
        return failure('invalid_input', 'Old and new text are required.');

      return await answerEdit({ ...parsed.data, path: params.path });
    }

    if (call.method === 'fs.write') {
      const parsed = writeParamsSchema.safeParse(call.params);

      if (!parsed.success)
        return failure('invalid_input', 'File content is required.');

      return await answerWrite({ ...parsed.data, path: params.path });
    }

    return failure(
      'invalid_input',
      `${call.method} is not implemented by this file peer.`,
    );
  } catch (error) {
    if (error instanceof MachineProtocolError) throw error;

    return failure(
      'not_found',
      error instanceof Error ? error.message : String(error),
    );
  }
}

function byteMediaType(bytes: Buffer): string {
  if (
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return 'image/png';

  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])))
    return 'image/jpeg';

  if (bytes.subarray(0, 4).toString('ascii') === '%PDF')
    return 'application/pdf';

  return 'application/octet-stream';
}

async function answerBytes(
  params: z.infer<typeof bytesParamsSchema>,
  notify: (notification: {
    readonly method: string;
    readonly params?: JsonValue;
  }) => void,
): Promise<JsonValue> {
  const bytes = await readFile(params.path);

  for (
    let offset = 0, sequence = 0;
    offset < bytes.length;
    offset += 64 * 1024
  ) {
    notify({
      method: BYTES_NOTIFICATION,
      params: {
        seq: sequence,
        data: bytes.subarray(offset, offset + 64 * 1024).toString('base64'),
      },
    });
    sequence += 1;
  }

  return wireJson({ size: bytes.length, mediaType: byteMediaType(bytes) });
}

async function answerMcpServers(
  params: z.infer<typeof serverParamsSchema>,
  roots: ReadonlyArray<string>,
): Promise<JsonValue> {
  const root = await guardedPath(params.root, roots);

  if (root === undefined) pathNotRegistered();

  const content = await readFile(resolve(root, '.mcp.json'), 'utf8');
  const config = mcpConfigSchema.parse(JSON.parse(content));

  const servers = Object.entries(config.mcpServers).map(([name, server]) =>
    server.type === undefined
      ? { name, state: 'available' }
      : { name, state: 'available', transport: server.type },
  );

  return wireJson({ servers });
}

async function answerFileCall(
  call: PeerCall,
  options: MachineFilesPeerOptions,
  notify: (notification: {
    readonly method: string;
    readonly params?: JsonValue;
  }) => void,
): Promise<JsonValue> {
  options.onRequest?.(call.method);

  const roots = options.roots ?? ['/'];

  if (call.method === 'paths.list')
    return wireJson({
      paths: roots.map((path) => ({ path, recursive: true })),
      instructionFile: null,
    });

  if (call.method === 'mcp.servers') {
    const params = serverParamsSchema.safeParse(call.params);

    if (!params.success)
      return failure('invalid_input', 'A host root is required.');

    return answerMcpServers(params.data, roots);
  }

  const gitResult = await answerGitCall(call, roots);

  if (gitResult !== undefined) return gitResult;

  if (call.method === 'fs.bytes') {
    const params = bytesParamsSchema.safeParse(call.params);

    if (!params.success)
      return failure('invalid_input', 'A host path is required.');

    const path = await guardedPath(params.data.path, roots);

    if (path === undefined) pathNotRegistered();

    return answerBytes({ path }, notify);
  }

  const parsed = pathParamsSchema.safeParse(call.params);

  if (!parsed.success)
    return failure('invalid_input', 'A host path is required.');

  const path = await guardedPath(parsed.data.path, roots);

  if (path === undefined) pathNotRegistered();

  return answerFileMethod(call, { ...parsed.data, path });
}

function createFilePeer(options: MachineFilesPeerOptions): ProtocolPeer {
  return createProtocolPeer({
    roots: options.roots ?? ['/'],
    onNotification: options.onNotification,
    answer: async (call, _requestOptions, notify) => ({
      value: await answerFileCall(call, options, notify),
    }),
  });
}

export function machineFilesTransportFactory(
  options: Pick<MachineFilesPeerOptions, 'roots' | 'onRequest'> = {},
): MachineTransportFactory {
  return createFilePeer(options).factory;
}

export function machineFilesConnector(
  options: MachineFilesPeerOptions = {},
): MachineFilesConnector {
  const name = options.name ?? DEFAULT_LOCAL_MACHINE_NAME;
  const peer = createFilePeer(options);

  const connector = new MachineConnector({
    machines: { local: name, default: name, hosts: { [name]: {} } },
    hubVersion: '0.0.0-machine-files-test',
    bindIdentity: () => Promise.resolve('match'),
    transportFactory: peer.factory,
  });

  return Object.assign(connector, {
    peer: {
      sessions: peer.sessions,
      session: async (index: number) => peer.session(index),
    } satisfies MachineFilesPeer,
  });
}
