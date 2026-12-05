import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';

import type {
  StoredCredentialKind,
  StoredCredentialService,
} from '../../db/schema';
import type { CredentialKeyRing } from '../credential-keys';

export const PAYLOAD_FORMAT = 1;

export type PayloadBinding = {
  readonly id: string;
  readonly ownerUserId: string | null;
  readonly name: string | null;
  readonly service: StoredCredentialService;
  readonly kind: StoredCredentialKind;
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

function associatedData(
  binding: PayloadBinding,
  payloadFormat: number,
): Buffer {
  return Buffer.from(
    JSON.stringify([
      payloadFormat,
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

export type StaticKeySecret = z.infer<typeof staticKeySecretSchema>;

export type CodexLoginSecret = z.infer<typeof codexLoginSecretSchema>;

export type StoredSecret = StaticKeySecret | CodexLoginSecret;

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export function sealPayload(
  ring: CredentialKeyRing,
  binding: PayloadBinding,
  secret: StoredSecret,
): SealedPayload {
  const key = ring.primary;

  if (key === null)
    throw new Error('no credential encryption key is configured');

  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key.material, nonce);
  cipher.setAAD(associatedData(binding, PAYLOAD_FORMAT));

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
  if (sealed.payloadFormat !== PAYLOAD_FORMAT) {
    throw new CredentialDecryptError('unsupported_format');
  }

  const key = ring.byId.get(sealed.keyId);

  if (key === undefined) throw new CredentialDecryptError('unknown_key_id');

  if (sealed.payload.length < NONCE_BYTES + TAG_BYTES) {
    throw new CredentialDecryptError('authentication_failed');
  }

  const nonce = sealed.payload.subarray(0, NONCE_BYTES);
  const tag = sealed.payload.subarray(sealed.payload.length - TAG_BYTES);

  const ciphertext = sealed.payload.subarray(
    NONCE_BYTES,
    sealed.payload.length - TAG_BYTES,
  );

  try {
    const decipher = createDecipheriv('aes-256-gcm', key.material, nonce);
    decipher.setAAD(associatedData(binding, sealed.payloadFormat));
    decipher.setAuthTag(tag);

    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new CredentialDecryptError('authentication_failed');
  }
}

function openSecret<T extends z.ZodType>(
  ring: CredentialKeyRing,
  binding: PayloadBinding,
  sealed: SealedPayload,
  options: { readonly expectedKind: string; readonly schema: T },
): z.infer<T> {
  if (binding.kind !== options.expectedKind) {
    throw new CredentialDecryptError('unsupported_format');
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(decryptPayload(ring, binding, sealed));
  } catch (error) {
    if (error instanceof CredentialDecryptError) throw error;

    throw new CredentialDecryptError('authentication_failed');
  }

  const result = options.schema.safeParse(parsed);

  if (!result.success)
    throw new CredentialDecryptError('authentication_failed');

  return result.data;
}

export function openStaticKey(
  ring: CredentialKeyRing,
  binding: PayloadBinding,
  sealed: SealedPayload,
): StaticKeySecret {
  return openSecret(ring, binding, sealed, {
    expectedKind: 'api_key',
    schema: staticKeySecretSchema,
  });
}

export function openCodexLogin(
  ring: CredentialKeyRing,
  binding: PayloadBinding,
  sealed: SealedPayload,
): CodexLoginSecret {
  return openSecret(ring, binding, sealed, {
    expectedKind: 'oauth',
    schema: codexLoginSecretSchema,
  });
}
