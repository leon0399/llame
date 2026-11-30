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

  it('Stops terminal input at Enter', async () => {
    const input = terminalInput(Buffer.from('typed-key\rnot-read'));

    await expect(readImportKey(input)).resolves.toBe('typed-key');
  });

  it('Backspace removes the previous terminal byte', async () => {
    const input = terminalInput(Buffer.from([97, 98, 127, 99, 10]));

    await expect(readImportKey(input)).resolves.toBe('ac');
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
