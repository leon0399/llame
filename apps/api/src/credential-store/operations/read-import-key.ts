const MAX_IMPORT_BYTES = 65_536;
const TERMINAL_END_BYTES = new Set([4, 10, 13]);
const TERMINAL_BACKSPACE_BYTES = new Set([8, 127]);

type ImportInput = AsyncIterable<string | Uint8Array> & {
  readonly isTTY?: boolean;
  setRawMode?: (mode: boolean) => void;
};

type ImportProgress = {
  readonly size: number;
  readonly finished: boolean;
};

function consumeByte(
  byte: number,
  buffer: Uint8Array,
  size: number,
  terminal: boolean,
): number {
  if (terminal && byte === 3) throw new Error('import cancelled');

  if (terminal && TERMINAL_END_BYTES.has(byte)) return -1;

  if (terminal && TERMINAL_BACKSPACE_BYTES.has(byte))
    return Math.max(0, size - 1);

  if (size === buffer.length) throw new Error('the key is too long');

  buffer[size] = byte;

  return size + 1;
}

function consumeChunk(
  bytes: Uint8Array,
  buffer: Uint8Array,
  start: number,
  terminal: boolean,
): ImportProgress {
  let size = start;

  for (const byte of bytes) {
    const next = consumeByte(byte, buffer, size, terminal);

    if (next < 0) return { size, finished: true };

    size = next;
  }

  return { size, finished: false };
}

export async function readImportKey(input: ImportInput): Promise<string> {
  const buffer = Buffer.alloc(MAX_IMPORT_BYTES);
  let size = 0;
  const terminal = input.isTTY === true;
  const setRawMode = input.setRawMode;

  if (terminal) setRawMode?.(true);

  try {
    for await (const chunk of input) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const progress = consumeChunk(bytes, buffer, size, terminal);
      size = progress.size;

      if (progress.finished) return buffer.toString('utf8', 0, size);
    }
  } finally {
    if (terminal) setRawMode?.(false);
  }

  return buffer.toString('utf8', 0, size);
}
