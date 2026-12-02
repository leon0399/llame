import { Code, ConnectError } from '@connectrpc/connect';

import { PassThrough } from 'node:stream';
import { afterEach, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import {
  EntryKind,
  FileFailureReason,
  MachineProtocolError,
  GetEntryResponseSchema,
  ListDirectoryResponseSchema,
  MEDIA_MAX_BYTES,
  ReadBytesResponseSchema,
  ReadLinesResponseSchema,
  ReplaceTextResponseSchema,
  WriteFileResponseSchema,
} from '@workspace/machine-protocol';
import {
  renderEditText,
  renderReadText,
  renderWriteText,
} from '@workspace/native-file-tools';
import { MachineSession } from '../machine-session.js';
import { readMediaSignature } from './files-read-directory.js';
import {
  bytesHandler,
  editHandler,
  listHandler,
  readHandler,
  statHandler,
  writeHandler,
} from './files.js';

const path = '/work/notes.md';

const entry = {
  name: path,
  kind: EntryKind.FILE,
  size: 15n,
  canonicalPath: path,
};

const lines = ['# Title', 'first', 'second', 'third'];

const sessions: Array<MachineSession> = [];

afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

const session = () => {
  const connection = new PassThrough();

  const session = new MachineSession({
    name: 'files-test',
    hubVersion: 'test',
    transport: {
      input: connection,
      output: connection,
      close: () => connection.end(),
      ended: new Promise(() => undefined),
    },
  });

  sessions.push(session);

  vi.spyOn(session.clients.files, 'getEntry').mockResolvedValue(
    create(GetEntryResponseSchema, { result: { case: 'entry', value: entry } }),
  );
  vi.spyOn(session.clients.files, 'listDirectory').mockResolvedValue(
    create(ListDirectoryResponseSchema, {
      result: {
        case: 'directory',
        value: {
          entries: [{ name: 'notes.md', kind: EntryKind.FILE }],
          total: 1,
        },
      },
    }),
  );
  vi.spyOn(session.clients.files, 'readLines').mockImplementation(
    ({ startLine, limit }) => {
      const firstLine = startLine ?? 1;

      return Promise.resolve(
        create(ReadLinesResponseSchema, {
          result: {
            case: 'lines',
            value: {
              lines: lines.slice(firstLine - 1, firstLine - 1 + (limit ?? 0)),
              startLine: firstLine,
              lineCount: lines.length,
              lineEnding: '\n',
              truncated: false,
            },
          },
        }),
      );
    },
  );

  vi.spyOn(session.clients.files, 'replaceText').mockResolvedValue(
    create(ReplaceTextResponseSchema, {
      result: {
        case: 'replaced',
        value: { startLine: 3, lineCount: 4 },
      },
    }),
  );
  vi.spyOn(session.clients.files, 'writeFile').mockResolvedValue(
    create(WriteFileResponseSchema, {
      result: { case: 'written', value: { created: true, size: 4n } },
    }),
  );
  vi.spyOn(session.clients.files, 'readBytes').mockImplementation(() =>
    (async function* () {
      await Promise.resolve();
      yield create(ReadBytesResponseSchema, {
        result: { case: 'size', value: 12n },
      });
      yield create(ReadBytesResponseSchema, {
        result: {
          case: 'chunk',
          value: new Uint8Array(Buffer.from('plain text\n')),
        },
      });
    })(),
  );

  const callOptionsSpy = vi.spyOn(session, 'callOptions');

  return Object.assign(session, { callOptionsSpy });
};

const envelope = { budgetMs: 1000 };
const display = { displayPrefix: 'machine://test' };

function mockByteStream(
  fake: MachineSession,
  size: bigint | undefined,
  ...chunks: Array<Uint8Array>
) {
  return vi.mocked(fake.clients.files.readBytes).mockImplementation(() =>
    (async function* () {
      await Promise.resolve();

      if (size !== undefined) {
        yield create(ReadBytesResponseSchema, {
          result: { case: 'size', value: size },
        });
      }

      for (const chunk of chunks) {
        yield create(ReadBytesResponseSchema, {
          result: { case: 'chunk', value: chunk },
        });
      }
    })(),
  );
}

describe('wire file handlers', () => {
  it('keeps not_found when an exact entry cannot list its parent for suggestions', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        result: {
          case: 'failure',
          value: {
            reason: FileFailureReason.NOT_FOUND,
            message: 'File not found.',
          },
        },
      }),
    );
    vi.mocked(fake.clients.files.listDirectory).mockRejectedValue(
      new MachineProtocolError(
        'path_not_registered',
        'Parent is not registered.',
      ),
    );
    await expect(
      readHandler(fake, { envelope, path, options: display }),
    ).resolves.toEqual({
      status: 'error',
      type: 'not_found',
      message: 'File not found.',
    });
  });

  it('does not reinterpret an entry I/O failure as a missing file', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        result: {
          case: 'failure',
          value: {
            reason: FileFailureReason.IO,
            message: 'Cannot inspect file.',
          },
        },
      }),
    );
    await expect(
      readHandler(fake, { envelope, path, options: display }),
    ).resolves.toEqual({
      status: 'error',
      type: 'executor_unavailable',
      message: 'Cannot inspect file.',
    });
    expect(fake.clients.files.listDirectory).not.toHaveBeenCalled();
  });

  it('propagates a parent-list failure other than missing tree admission', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        result: {
          case: 'failure',
          value: {
            reason: FileFailureReason.NOT_FOUND,
            message: 'File not found.',
          },
        },
      }),
    );
    vi.mocked(fake.clients.files.listDirectory).mockRejectedValue(
      new MachineProtocolError('budget_exhausted', 'Budget exhausted.'),
    );
    await expect(
      readHandler(fake, { envelope, path, options: display }),
    ).rejects.toMatchObject({ code: 'budget_exhausted' });
  });

  it('keeps similar-name suggestions inside registered directories', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        result: {
          case: 'failure',
          value: {
            reason: FileFailureReason.NOT_FOUND,
            message: 'File not found.',
          },
        },
      }),
    );
    await expect(
      readHandler(fake, { envelope, path: '/work/note.md', options: display }),
    ).resolves.toMatchObject({
      status: 'error',
      type: 'not_found',
      message: 'File not found. Similar names in the same directory: notes.md.',
    });
  });

  it.each([
    [
      FileFailureReason.NOT_FOUND,
      'not_found',
      'File not found. Parent directory does not exist.',
    ],
    [FileFailureReason.IO, 'executor_unavailable', 'Cannot list parent.'],
  ] as const)(
    'preserves parent suggestion failure %s',
    async (reason, type, message) => {
      const fake = session();
      vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
        create(GetEntryResponseSchema, {
          result: {
            case: 'failure',
            value: {
              reason: FileFailureReason.NOT_FOUND,
              message: 'File not found.',
            },
          },
        }),
      );
      vi.mocked(fake.clients.files.listDirectory).mockResolvedValue(
        create(ListDirectoryResponseSchema, {
          result: {
            case: 'failure',
            value: { reason, message: 'Cannot list parent.' },
          },
        }),
      );
      await expect(
        readHandler(fake, { envelope, path, options: display }),
      ).resolves.toMatchObject({ status: 'error', type, message });
    },
  );

  it('reports no similar name when the listed entries do not match', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        result: {
          case: 'failure',
          value: {
            reason: FileFailureReason.NOT_FOUND,
            message: 'File not found.',
          },
        },
      }),
    );
    await expect(
      readHandler(fake, {
        envelope,
        path: '/work/completely-different.xyz',
        options: display,
      }),
    ).resolves.toEqual({
      status: 'error',
      type: 'not_found',
      message: 'File not found.',
    });
  });

  it('refuses a malformed parent listing instead of inventing suggestions', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        result: {
          case: 'failure',
          value: {
            reason: FileFailureReason.NOT_FOUND,
            message: 'File not found.',
          },
        },
      }),
    );
    vi.mocked(fake.clients.files.listDirectory).mockResolvedValue(
      create(ListDirectoryResponseSchema),
    );
    await expect(
      readHandler(fake, { envelope, path, options: display }),
    ).rejects.toThrow('Parent directory response did not contain a listing.');
  });

  it('maps stat and list primitives', async () => {
    const fake = session();
    await expect(statHandler(fake, { envelope, path })).resolves.toEqual({
      kind: 'file',
      size: 15,
      realPath: path,
      isLink: false,
    });
    await expect(
      listHandler(fake, { envelope, path: '/work' }),
    ).resolves.toEqual({
      entries: [{ name: 'notes.md', kind: 'file' }],
      totalCount: 1,
      truncated: false,
    });
  });

  it('uses the daemon canonical destination for a missing stat', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        canonicalPath: '/work/missing/notes.md',
        result: {
          case: 'failure',
          value: {
            reason: FileFailureReason.NOT_FOUND,
            message: 'File not found.',
          },
        },
      }),
    );

    await expect(statHandler(fake, { envelope, path })).resolves.toEqual({
      kind: 'missing',
      realPath: '/work/missing/notes.md',
      isLink: false,
    });
  });

  it('omits canonical metadata for a missing destination the daemon could not verify', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        result: {
          case: 'failure',
          value: { reason: FileFailureReason.NOT_FOUND },
        },
      }),
    );
    await expect(statHandler(fake, { envelope, path })).resolves.toStrictEqual({
      kind: 'missing',
      isLink: false,
    });
  });

  it('does not use the submitted name when canonical stat metadata is absent', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        result: {
          case: 'entry',
          value: { name: path, kind: EntryKind.FILE },
        },
      }),
    );

    const result = await statHandler(fake, { envelope, path });

    expect(result).toStrictEqual({ kind: 'file', isLink: false });
  });

  it('reads a directory tree and preserves entry and symlink kinds', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        result: {
          case: 'entry',
          value: { name: '/work', kind: EntryKind.DIRECTORY },
        },
      }),
    );
    vi.mocked(fake.clients.files.listDirectory).mockImplementation(
      ({ path: directory }) =>
        Promise.resolve(
          create(ListDirectoryResponseSchema, {
            result: {
              case: 'directory',
              value:
                directory === '/work'
                  ? {
                      entries: [
                        { name: 'notes.md', kind: EntryKind.FILE },
                        { name: 'nested', kind: EntryKind.DIRECTORY },
                        { name: '.git', kind: EntryKind.DIRECTORY },
                        { name: 'node_modules', kind: EntryKind.DIRECTORY },
                        {
                          name: 'linked',
                          kind: EntryKind.SYMLINK,
                          linkTarget: 'notes.md',
                          targetKind: EntryKind.FILE,
                        },
                        { name: 'socket', kind: EntryKind.OTHER },
                      ],
                      total: 6,
                    }
                  : {
                      entries: [{ name: 'child.md', kind: EntryKind.FILE }],
                      total: 1,
                    },
            },
          }),
        ),
    );

    const result = await readHandler(fake, {
      envelope,
      path: '/work',
      options: display,
    });

    expect(result).toMatchObject({
      status: 'success',
      kind: 'directory',
      path: 'machine://test/work',
      entryCount: 6,
    });

    if (result.status === 'success' && result.kind === 'directory') {
      expect(result.content).toContain('notes.md');
      expect(result.content).toContain('nested/');
      expect(result.content).toContain('linked@ -> notes.md');
      expect(result.content).toContain('socket');
      expect(result.content).toContain('child.md');
    }

    expect(fake.clients.files.listDirectory).toHaveBeenCalledWith(
      { path: '/work/nested', offset: 0, limit: 1 },
      expect.anything(),
    );

    const listed = vi
      .mocked(fake.clients.files.listDirectory)
      .mock.calls.map(([request]) => request.path);

    expect(listed).not.toContain('/work/.git');
    expect(listed).not.toContain('/work/node_modules');

    if (result.status === 'success' && result.kind === 'directory') {
      expect(result.content).toContain('.git/');
      expect(result.content).toContain('node_modules/');
    }
  });

  it('keeps an unreadable child directory from failing its parent read', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        result: {
          case: 'entry',
          value: { name: '/work', kind: EntryKind.DIRECTORY },
        },
      }),
    );
    vi.mocked(fake.clients.files.listDirectory).mockImplementation(
      ({ path: directory }) => {
        if (directory === '/work/private')
          return Promise.reject(new Error('permission denied'));

        return Promise.resolve(
          create(ListDirectoryResponseSchema, {
            result: {
              case: 'directory',
              value:
                directory === '/work'
                  ? {
                      entries: [
                        { name: 'private', kind: EntryKind.DIRECTORY },
                        { name: 'public', kind: EntryKind.DIRECTORY },
                      ],
                      total: 2,
                    }
                  : {
                      entries: [{ name: 'child.md', kind: EntryKind.FILE }],
                      total: 1,
                    },
            },
          }),
        );
      },
    );

    const result = await readHandler(fake, {
      envelope,
      path: '/work',
      options: display,
    });

    expect(result).toMatchObject({ status: 'success', kind: 'directory' });

    if (result.status === 'success' && result.kind === 'directory') {
      expect(result.content).toContain('private/');
      expect(result.content).toContain('public/');
      expect(result.content).toContain('child.md');
    }
  });

  it('does not mark later siblings over-budget after one large child', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        result: {
          case: 'entry',
          value: { name: '/work', kind: EntryKind.DIRECTORY },
        },
      }),
    );
    vi.mocked(fake.clients.files.listDirectory).mockImplementation(
      ({ path: directory }) =>
        Promise.resolve(
          create(ListDirectoryResponseSchema, {
            result: {
              case: 'directory',
              value:
                directory === '/work'
                  ? {
                      entries: [
                        { name: 'huge', kind: EntryKind.DIRECTORY },
                        { name: 'later', kind: EntryKind.DIRECTORY },
                      ],
                      total: 2,
                    }
                  : directory === '/work/huge'
                    ? { entries: [], total: 10_001 }
                    : {
                        entries: [{ name: 'child.md', kind: EntryKind.FILE }],
                        total: 1,
                      },
            },
          }),
        ),
    );

    const result = await readHandler(fake, {
      envelope,
      path: '/work',
      options: display,
    });

    expect(result).toMatchObject({ status: 'success', kind: 'directory' });

    if (result.status === 'success' && result.kind === 'directory') {
      expect(result.content).toContain('huge/');
      expect(result.content).toContain('… 10001 entries');
      expect(result.content).toContain('later/');
      expect(result.content).not.toContain('… 1 entries');
    }

    const childPaths = vi
      .mocked(fake.clients.files.listDirectory)
      .mock.calls.map(([request]) => request.path)
      .filter((path) => path !== '/work');

    expect(childPaths).toEqual(['/work/huge']);
  });

  it('reports the daemon canonical target for a symlink stat', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.getEntry).mockResolvedValue(
      create(GetEntryResponseSchema, {
        result: {
          case: 'entry',
          value: {
            name: '/work/link.md',
            kind: EntryKind.SYMLINK,
            canonicalPath: '/work/target.md',
          },
        },
      }),
    );

    await expect(
      statHandler(fake, { envelope, path: '/work/link.md' }),
    ).resolves.toEqual({
      kind: 'other',
      realPath: '/work/target.md',
      isLink: true,
    });
  });

  it.each([
    ['PDF', '255044462d', 'application/pdf'],
    ['PNG', '89504e470d0a1a0a', 'image/png'],
    ['JPEG', 'ffd8ff', 'image/jpeg'],
    ['GIF87a', '474946383761', 'image/gif'],
    ['GIF89a', '474946383961', 'image/gif'],
    ['WebP', '524946460000000057454250', 'image/webp'],
    ['incomplete PNG', '89504e470d0a1a', undefined],
    ['JPEG missing the first marker byte', '00d8ff', undefined],
    ['JPEG missing the second marker byte', 'ff00ff', undefined],
    ['JPEG missing the third marker byte', 'ffd800', undefined],
    ['unknown GIF version', '474946383861', undefined],
    ['RIFF containing WAVE', '524946460000000057415645', undefined],
    ['WEBP outside RIFF', '4a554e4b0000000057454250', undefined],
  ])(
    'checks the %s signature across byte frames',
    async (_, signature, expected) => {
      const fake = session();
      const bytes = Buffer.from(signature, 'hex');

      const readBytes = mockByteStream(
        fake,
        BigInt(bytes.byteLength),
        bytes.subarray(0, 2),
        bytes.subarray(2),
      );

      await expect(readMediaSignature(fake, path)).resolves.toBe(expected);
      expect(readBytes).toHaveBeenCalledWith(
        { path, offset: 0n, limit: 12n },
        expect.anything(),
      );
    },
  );

  it('falls back to text when the byte probe is unimplemented', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.readBytes).mockImplementation(() => {
      throw new ConnectError('Byte reads unavailable', Code.Unimplemented);
    });

    await expect(
      readHandler(fake, { envelope, path, options: display }),
    ).resolves.toMatchObject({ status: 'success', kind: 'file' });
    expect(fake.clients.files.readLines).toHaveBeenCalled();
  });

  it('ignores a signature from a byte stream without its size', async () => {
    const fake = session();
    mockByteStream(fake, undefined, Buffer.from('%PDF-1.7'));

    await expect(readMediaSignature(fake, path)).resolves.toBeUndefined();
  });

  it('discards a signature when the byte stream reports an I/O failure', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.readBytes).mockImplementation(() =>
      (async function* () {
        await Promise.resolve();
        yield create(ReadBytesResponseSchema, {
          result: { case: 'size', value: 40n },
        });
        yield create(ReadBytesResponseSchema, {
          result: { case: 'chunk', value: Buffer.from('%PDF-1.7') },
        });
        yield create(ReadBytesResponseSchema, {
          result: {
            case: 'failure',
            value: { reason: FileFailureReason.IO, message: 'Read failed.' },
          },
        });
      })(),
    );

    await expect(readMediaSignature(fake, path)).resolves.toBeUndefined();
  });

  it('refuses a UTF-8-valid PDF before the text path decodes it', async () => {
    const fake = session();
    const pdf = Buffer.from('%PDF-1.7\nThis is valid UTF-8 text.');

    vi.mocked(fake.clients.files.readBytes).mockImplementation(() =>
      (async function* () {
        await Promise.resolve();

        yield create(ReadBytesResponseSchema, {
          result: { case: 'size', value: BigInt(pdf.byteLength) },
        });
        yield create(ReadBytesResponseSchema, {
          result: { case: 'chunk', value: pdf.subarray(0, 12) },
        });
      })(),
    );

    await expect(
      readHandler(fake, {
        envelope,
        path,
        options: display,
      }),
    ).resolves.toEqual({
      status: 'error',
      type: 'invalid_utf8',
      message: 'The file is not valid UTF-8 text.',
    });
    expect(fake.clients.files.readLines).not.toHaveBeenCalled();
  });

  it('preserves the BOM and exact line endings for raw reads', async () => {
    const fake = session();
    const source = Buffer.from('\uFEFFone\r\ntwo\nthree\r\nfour');
    mockByteStream(fake, BigInt(source.byteLength), source);

    const result = await readHandler(fake, {
      envelope,
      path,
      options: { ...display, selector: 'raw' },
    });

    expect(result).toMatchObject({
      status: 'success',
      representation: 'raw',
      content: '\uFEFFone\r\ntwo\nthree\r\nfour',
      lineCount: 4,
      truncated: false,
    });
    expect(fake.clients.files.readLines).not.toHaveBeenCalled();
    expect(fake.clients.files.readBytes).toHaveBeenCalledWith(
      { path, offset: 0n, limit: 4_194_304n },
      expect.anything(),
    );
  });

  it('falls back to line reads when raw bytes are incomplete', async () => {
    const fake = session();
    mockByteStream(fake, 20n, Buffer.from('partial'));

    await expect(
      readHandler(fake, {
        envelope,
        path,
        options: { ...display, selector: 'raw' },
      }),
    ).resolves.toMatchObject({
      status: 'success',
      representation: 'raw',
      content: '# Title\nfirst\nsecond\nthird\n',
    });
    expect(fake.clients.files.readLines).toHaveBeenCalled();
  });

  it.each([
    ['malformed UTF-8', Uint8Array.of(0xc3, 0x28)],
    ['a PDF with valid UTF-8 bytes', Buffer.from('%PDF-1.7\n')],
  ])('rejects %s in a complete raw stream', async (_, bytes) => {
    const fake = session();
    mockByteStream(fake, BigInt(bytes.byteLength), bytes);

    await expect(
      readHandler(fake, {
        envelope,
        path,
        options: { ...display, selector: 'raw' },
      }),
    ).resolves.toMatchObject({ status: 'error', type: 'invalid_utf8' });
    expect(fake.clients.files.readLines).not.toHaveBeenCalled();
  });

  it('paginates a raw byte read at the next logical line', async () => {
    const fake = session();

    const source = Buffer.from(
      Array.from({ length: 2001 }, (_, index) =>
        index === 2000 ? 'tail\r\n' : index % 2 === 0 ? 'x\r\n' : 'x\n',
      ).join(''),
    );

    vi.mocked(fake.clients.files.readBytes).mockImplementation(() =>
      (async function* () {
        await Promise.resolve();

        yield create(ReadBytesResponseSchema, {
          result: { case: 'size', value: BigInt(source.byteLength) },
        });
        yield create(ReadBytesResponseSchema, {
          result: { case: 'chunk', value: source },
        });
      })(),
    );

    const result = await readHandler(fake, {
      envelope,
      path,
      options: { ...display, selector: 'raw' },
    });

    expect(result).toMatchObject({
      status: 'success',
      representation: 'raw',
      lineCount: 2001,
      truncated: true,
      nextOffset: 2000,
    });

    if (result.status !== 'success' || result.kind !== 'file')
      throw new Error('Expected a raw file read.');

    expect(result.content).toMatch(/x\r\nx\n$/u);
    expect(result.content).not.toContain('tail');
    expect(fake.clients.files.readLines).not.toHaveBeenCalled();
  });

  it('bounds a selected line read to the selector window', async () => {
    const fake = session();

    await readHandler(fake, {
      envelope,
      path,
      options: { ...display, selector: 'L1-20' },
    });

    expect(fake.clients.files.readLines).toHaveBeenCalledTimes(1);
    const request = vi.mocked(fake.clients.files.readLines).mock.calls[0]?.[0];
    expect(request).toMatchObject({ startLine: 1 });
    expect(request?.limit).toBeLessThanOrEqual(22);
  });
  it('reads a later absolute selector window with source line numbers', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.readLines).mockImplementation(
      ({ startLine, limit }) =>
        Promise.resolve(
          create(ReadLinesResponseSchema, {
            result: {
              case: 'lines',
              value: {
                lines: Array.from(
                  { length: limit ?? 0 },
                  (_, index) => `line ${(startLine ?? 1) + index}`,
                ),
                startLine: startLine ?? 1,
                lineCount: 500,
                lineEnding: '\n',
                truncated: false,
              },
            },
          }),
        ),
    );

    const result = await readHandler(fake, {
      envelope,
      path,
      options: { ...display, selector: 'L300-302' },
    });

    expect(fake.clients.files.readLines).toHaveBeenCalledWith(
      expect.objectContaining({ startLine: 299, limit: 5 }),
      expect.anything(),
    );
    expect(renderReadText(result)).toContain(
      'machine://test/work/notes.md:L299-303 of 500 lines\n299: line 299\n300: line 300\n301: line 301\n302: line 302\n303: line 303',
    );
  });

  it('renders a selected markdown window using the native read renderer', async () => {
    const result = await readHandler(session(), {
      envelope,
      path,
      options: { ...display, selector: 'L2-3' },
    });

    expect(renderReadText(result)).toBe(
      'machine://test/work/notes.md:L1-4 of 4 lines\n1: # Title\n2: first\n3: second\n4: third',
    );
  });

  it('renders multi-range and outline reads with native engine output', async () => {
    const fake = session();

    const multi = await readHandler(fake, {
      envelope,
      path,
      options: { ...display, selector: '1,3' },
    });

    expect(renderReadText(multi)).toBe(
      'machine://test/work/notes.md:L1-4 of 4 lines\n1: # Title\n2: first\n3: second\n4: third',
    );

    const outline = await readHandler(fake, {
      envelope,
      path,
      options: { ...display, selector: 'outline' },
    });

    expect(outline).toMatchObject({
      status: 'success',
      representation: 'outline',
    });
  });

  it('renders edit and write results with the native mutation renderers', async () => {
    const fake = session();

    const edited = await editHandler(fake, {
      envelope,
      path,
      options: display,
      oldText: 'second',
      newText: 'changed',
    });

    expect(renderEditText(edited)).toBe(
      'edited machine://test/work/notes.md: line 3, 1 -> 1 line (4 lines total)\n1: # Title\n2: first\n3: second\n4: third',
    );

    const written = await writeHandler(fake, {
      envelope,
      path,
      options: display,
      content: 'new\n',
    });

    expect(renderWriteText(written)).toBe(
      'created machine://test/work/notes.md (1 line)',
    );
    expect(fake.clients.files.writeFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ createParents: true }),
      expect.anything(),
    );

    await writeHandler(fake, {
      envelope,
      path,
      options: display,
      content: 'replacement\n',
      replace: true,
    });

    expect(fake.clients.files.writeFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ createParents: false }),
      expect.anything(),
    );
    expect(fake.callOptionsSpy).toHaveBeenCalled();
  });
  it('marks a lost write reply as an uncertain dispatched mutation', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.writeFile).mockRejectedValue(
      new ConnectError('connection lost', Code.Unavailable),
    );

    await expect(
      writeHandler(fake, {
        envelope,
        path,
        options: display,
        content: 'possibly written\n',
      }),
    ).rejects.toMatchObject({ name: 'MachineUnavailableError', sent: true });
  });
  it('marks a lost post-edit read reply as an uncertain mutation', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.readLines).mockRejectedValue(
      new ConnectError('connection lost after replacement', Code.Unavailable),
    );

    await expect(
      editHandler(fake, {
        envelope,
        path,
        options: display,
        oldText: 'second',
        newText: 'changed',
      }),
    ).rejects.toMatchObject({ name: 'MachineUnavailableError', sent: true });
  });

  it('streams and sniffs fs.bytes chunks', async () => {
    const fake = session();
    vi.mocked(fake.clients.files.readBytes).mockImplementation(() =>
      (async function* () {
        await Promise.resolve();

        yield create(ReadBytesResponseSchema, {
          result: { case: 'size', value: 12n },
        });
        yield create(ReadBytesResponseSchema, {
          result: {
            case: 'chunk',
            value: new Uint8Array([
              0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            ]),
          },
        });
      })(),
    );
    const onNotification = vi.fn();
    await expect(
      bytesHandler(fake, { envelope, path }, { onNotification }),
    ).resolves.toEqual({ size: 12, mediaType: 'image/png' });
    expect(onNotification).toHaveBeenCalledWith({
      method: 'bytes',
      params: { seq: 0, data: 'iVBORw0KGgo=' },
    });
  });
  it('refuses a large non-media byte stream before transferring its body', async () => {
    const fake = session();
    const transferred: Array<number> = [];
    const readBytes = vi.mocked(fake.clients.files.readBytes);
    readBytes.mockImplementation(({ limit }) =>
      (async function* () {
        await Promise.resolve();
        expect(limit).toBe(BigInt(MEDIA_MAX_BYTES));
        yield create(ReadBytesResponseSchema, {
          result: { case: 'size', value: 100n * 1024n * 1024n },
        });
        transferred.push(1);
        yield create(ReadBytesResponseSchema, {
          result: { case: 'chunk', value: new Uint8Array(8192).fill(0x41) },
        });
        transferred.push(2);
        yield create(ReadBytesResponseSchema, {
          result: { case: 'chunk', value: new Uint8Array(8192).fill(0x42) },
        });
      })(),
    );

    const onNotification = vi.fn();
    await expect(
      bytesHandler(fake, { envelope, path }, { onNotification }),
    ).resolves.toMatchObject({
      status: 'error',
      type: 'unsupported_media_type',
    });
    expect(transferred).toEqual([1]);
    expect(onNotification).not.toHaveBeenCalled();
    expect(readBytes).toHaveBeenCalledWith(
      expect.objectContaining({ limit: BigInt(MEDIA_MAX_BYTES) }),
      expect.anything(),
    );
  });
});
