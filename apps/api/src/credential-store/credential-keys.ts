import { createHash } from 'node:crypto';

export type CredentialKey = {
  readonly id: string;
  readonly material: Buffer;
};

export type CredentialKeyRing = {
  readonly primary: CredentialKey | null;
  readonly byId: ReadonlyMap<string, CredentialKey>;
};

export class CredentialKeyError extends Error {
  constructor(
    readonly index: number,
    readonly reason: 'not_base64_32_bytes' | 'duplicate_key_id',
  ) {
    super(
      reason === 'duplicate_key_id'
        ? `credential key at index ${index} has a duplicate key id`
        : `credential key at index ${index} is not base64 of 32 bytes`,
    );
    this.name = 'CredentialKeyError';
  }
}

function parseKey(value: string, index: number): CredentialKey {
  const trimmed = value.trim();
  const hasStandardAlphabet = /[+/]/.test(trimmed);
  const hasUrlAlphabet = /[-_]/.test(trimmed);

  if (
    !trimmed ||
    (hasStandardAlphabet && hasUrlAlphabet) ||
    !/^[A-Za-z0-9+/_-]*={0,2}$/.test(trimmed)
  ) {
    throw new CredentialKeyError(index, 'not_base64_32_bytes');
  }

  const standard = trimmed.replaceAll('-', '+').replaceAll('_', '/');
  const withoutPadding = standard.replace(/=+$/, '');
  const material = Buffer.from(standard, 'base64');
  const encoded = material.toString('base64');
  const canonicalWithoutPadding = encoded.replace(/=+$/, '');
  const suppliedPadding = standard.length - withoutPadding.length;
  const expectedPadding = encoded.length - canonicalWithoutPadding.length;

  if (
    material.length !== 32 ||
    canonicalWithoutPadding !== withoutPadding ||
    (suppliedPadding > 0 && suppliedPadding !== expectedPadding)
  ) {
    throw new CredentialKeyError(index, 'not_base64_32_bytes');
  }

  const id = createHash('sha256')
    .update(material)
    .digest()
    .subarray(0, 8)
    .toString('hex');

  return { id, material };
}

export function parseCredentialKeys(
  values: ReadonlyArray<string>,
): CredentialKeyRing {
  const byId = new Map<string, CredentialKey>();
  let primary: CredentialKey | null = null;

  values.forEach((value, index) => {
    const key = parseKey(value, index);

    if (byId.has(key.id)) {
      throw new CredentialKeyError(index, 'duplicate_key_id');
    }

    if (primary === null) primary = key;
    byId.set(key.id, key);
  });

  return { primary, byId };
}
