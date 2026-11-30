import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';

import { readImportKey } from './read-import-key';

class TerminalInput extends Readable {
  readonly isTTY = true;
  rawMode = false;
  readonly rawModes: Array<boolean> = [];

  constructor(...chunks: Array<Uint8Array>) {
    super({ read() {} });

    for (const chunk of chunks) this.push(chunk);
    this.push(null);
  }

  setRawMode(mode: boolean): void {
    this.rawMode = mode;
    this.rawModes.push(mode);
  }
}

function terminalInput(...chunks: Array<Uint8Array>) {
  return new TerminalInput(...chunks);
}

describe('readImportKey', () => {
  it('Returns piped input as-is', async () => {
    const input = Readable.from(['key\n']);

    await expect(readImportKey(input)).resolves.toBe('key\n');
  });

  it('Stops terminal input at Enter across chunks', async () => {
    const rawModes: Array<boolean> = [];

    const input: AsyncIterable<Uint8Array> & {
      readonly isTTY: true;
      setRawMode: (mode: boolean) => void;
    } = {
      isTTY: true,
      setRawMode: (mode) => rawModes.push(mode),
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('typed-key\n');
        await Promise.resolve();
        yield Buffer.from('not-read');
      },
    };

    await expect(readImportKey(input)).resolves.toBe('typed-key');
    expect(rawModes).toEqual([true, false]);
  });

  it('Continues terminal input after backspace at the start', async () => {
    const input: AsyncIterable<Uint8Array> & { readonly isTTY: true } = {
      isTTY: true,
      async *[Symbol.asyncIterator]() {
        yield Buffer.from([127]);
        await Promise.resolve();
        yield Buffer.from('key\n');
      },
    };

    await expect(readImportKey(input)).resolves.toBe('key');
  });

  it('Does not change raw mode for piped input', async () => {
    const rawModes: Array<boolean> = [];

    const input: AsyncIterable<Uint8Array> & {
      readonly isTTY: false;
      setRawMode: (mode: boolean) => void;
    } = {
      isTTY: false,
      setRawMode: (mode) => rawModes.push(mode),
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('key');
        await Promise.resolve();
        yield Buffer.from('file');
      },
    };

    await expect(readImportKey(input)).resolves.toBe('keyfile');
    expect(rawModes).toEqual([]);
  });

  it('Refuses terminal input after Ctrl-C', async () => {
    const input = terminalInput(Buffer.from([97, 3]));

    await expect(readImportKey(input)).rejects.toThrow('import cancelled');
  });

  it('Refuses input larger than 64 KiB', async () => {
    const input = Readable.from([Buffer.alloc(65_537, 97)]);

    await expect(readImportKey(input)).rejects.toThrow('the key is too long');
  });

  it('Restores raw mode after terminal input is cancelled', async () => {
    const input = terminalInput(Buffer.from([3]));

    await expect(readImportKey(input)).rejects.toThrow('import cancelled');
    expect(input.rawModes).toEqual([true, false]);
    expect(input.rawMode).toBe(false);
  });

  it('Restores raw mode after terminal input succeeds', async () => {
    const input = terminalInput(Buffer.from('key\n'));

    await expect(readImportKey(input)).resolves.toBe('key');
    expect(input.rawModes).toEqual([true, false]);
    expect(input.rawMode).toBe(false);
  });
});
