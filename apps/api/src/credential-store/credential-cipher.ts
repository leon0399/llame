import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { CredentialKeyRing } from './credential-keys';

export const PAYLOAD_FORMAT = 1;

export type PayloadBinding = {
  readonly id: string;
  readonly ownerUserId: string | null;
  readonly name: string | null;
  readonly service: string;
  readonly kind: string;
  readonly payloadFormat: number;
};

export type SealedPayload = {
  readonly keyId: string;
  readonly payloadFormat: number;
  readonly payload: Buffer;
};

export class CredentialDecryptError extends Error {
  constructor(
    readonly reason:
      | 'unknown_key_id'
      | 'unsupported_format'
      | 'authentication_failed',
  ) {
    super(`credential payload could not be decrypted (${reason})`);
    this.name = 'CredentialDecryptError';
  }
}

function associatedData(binding: PayloadBinding): Buffer {
  return Buffer.from(
    JSON.stringify([
      binding.payloadFormat,
      binding.id,
      binding.ownerUserId ?? '',
      binding.name ?? '',
      binding.service,
      binding.kind,
    ]),
    'utf8',
  );
}

const staticKeySecretSchema = z.object({ key: z.string().min(1) }).strict();

const codexLoginSecretSchema = z
  .object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    idToken: z.string().min(1),
    accountId: z.string().min(1),
  })
  .strict();

export type StaticKeySecret = { readonly key: string };

export type CodexLoginSecret = {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly idToken: string;
  readonly accountId: string;
};

export type StoredSecret = StaticKeySecret | CodexLoginSecret;

export function sealPayload(
  ring: CredentialKeyRing,
  binding: PayloadBinding,
  secret: StoredSecret,
): SealedPayload {
  const key = ring.primary;

  if (key === null)
    throw new Error('no credential encryption key is configured');

  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key.material, nonce);
  cipher.setAAD(associatedData(binding));

  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(secret), 'utf8')),
    cipher.final(),
  ]);

  const payload = Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]);

  return { keyId: key.id, payloadFormat: PAYLOAD_FORMAT, payload };
}

function decryptPayload(
  ring: CredentialKeyRing,
  binding: PayloadBinding,
  sealed: SealedPayload,
): string {
  if (
    binding.payloadFormat !== sealed.payloadFormat ||
    sealed.payloadFormat !== PAYLOAD_FORMAT
  ) {
    throw new CredentialDecryptError('unsupported_format');
  }

  const key = ring.byId.get(sealed.keyId);

  if (key === undefined) throw new CredentialDecryptError('unknown_key_id');

  if (sealed.payload.length < 28) {
    throw new CredentialDecryptError('authentication_failed');
  }

  const nonce = sealed.payload.subarray(0, 12);
  const tag = sealed.payload.subarray(sealed.payload.length - 16);
  const ciphertext = sealed.payload.subarray(12, sealed.payload.length - 16);

  try {
    const decipher = createDecipheriv('aes-256-gcm', key.material, nonce);
    decipher.setAAD(associatedData(binding));
    decipher.setAuthTag(tag);

    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new CredentialDecryptError('authentication_failed');
  }
}

export function openStaticKey(
  ring: CredentialKeyRing,
  binding: PayloadBinding,
  sealed: SealedPayload,
): StaticKeySecret {
  if (binding.kind !== 'api_key') {
    throw new CredentialDecryptError('unsupported_format');
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(decryptPayload(ring, binding, sealed));
  } catch (error) {
    if (error instanceof CredentialDecryptError) throw error;

    throw new CredentialDecryptError('authentication_failed');
  }

  const result = staticKeySecretSchema.safeParse(parsed);

  if (!result.success)
    throw new CredentialDecryptError('authentication_failed');

  return result.data;
}

export function openCodexLogin(
  ring: CredentialKeyRing,
  binding: PayloadBinding,
  sealed: SealedPayload,
): CodexLoginSecret {
  if (binding.kind !== 'oauth') {
    throw new CredentialDecryptError('unsupported_format');
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(decryptPayload(ring, binding, sealed));
  } catch (error) {
    if (error instanceof CredentialDecryptError) throw error;

    throw new CredentialDecryptError('authentication_failed');
  }

  const result = codexLoginSecretSchema.safeParse(parsed);

  if (!result.success)
    throw new CredentialDecryptError('authentication_failed');

  return result.data;
}
