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
        ? 'duplicates an earlier key'
        : 'must be base64 of exactly 32 bytes',
    );
    this.name = 'CredentialKeyError';
  }
}

function parseKey(value: string, index: number): CredentialKey {
  const trimmed = value.trim();

  if (
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      trimmed,
    )
  ) {
    throw new CredentialKeyError(index, 'not_base64_32_bytes');
  }

  const material = Buffer.from(trimmed, 'base64');

  if (material.length !== 32 || material.toString('base64') !== trimmed) {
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
