import {
  CredentialDecryptError,
  PAYLOAD_FORMAT,
  openCodexLogin,
  openStaticKey,
  sealPayload,
} from './credential-cipher';
import { parseCredentialKeys } from './credential-keys';
import type { PayloadBinding } from './credential-cipher';

const materialA = Buffer.alloc(32, 1);
const materialB = Buffer.alloc(32, 2);
const ringA = parseCredentialKeys([materialA.toString('base64')]);

const binding: PayloadBinding = {
  id: 'row-a',
  ownerUserId: null,
  name: 'alpha',
  service: 'static',
  kind: 'api_key',
};

const plaintext = { key: 'secret-value' };

function expectDecryptError(
  action: () => void,
  reason: CredentialDecryptError['reason'],
): void {
  let caught: unknown;

  try {
    action();
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(CredentialDecryptError);
  expect(caught).toMatchObject({ reason });
}

describe('credential payload cipher', () => {
  it('round trips a payload', () => {
    const sealed = sealPayload(ringA, binding, plaintext);

    expect(openStaticKey(ringA, binding, sealed)).toEqual(plaintext);
    expect(sealed.keyId).toBe(ringA.primary?.id);
    expect(sealed.payloadFormat).toBe(PAYLOAD_FORMAT);
  });

  it('uses a fresh nonce for two seals of the same plaintext', () => {
    const first = sealPayload(ringA, binding, plaintext);
    const second = sealPayload(ringA, binding, plaintext);

    expect(first.payload.subarray(0, 12)).not.toEqual(
      second.payload.subarray(0, 12),
    );
    expect(first.payload).not.toEqual(second.payload);
  });

  it('A copied ciphertext does not decrypt', () => {
    const sealed = sealPayload(ringA, binding, plaintext);
    const copiedBinding = { ...binding, id: 'row-b', ownerUserId: 'owner-b' };
    let caught: unknown;

    try {
      openStaticKey(ringA, copiedBinding, sealed);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CredentialDecryptError);
    expect(caught).toMatchObject({ reason: 'authentication_failed' });
    expect(caught).toBeInstanceOf(Error);

    if (caught instanceof Error) {
      expect(caught.message).not.toContain(plaintext.key);
    }
  });

  it('A swap of two names does not decrypt', () => {
    const sealed = sealPayload(ringA, binding, plaintext);

    expectDecryptError(
      () => openStaticKey(ringA, { ...binding, name: 'beta' }, sealed),
      'authentication_failed',
    );
  });

  it('A changed ciphertext does not decrypt', () => {
    const sealed = sealPayload(ringA, binding, plaintext);
    const ciphertextChanged = Buffer.from(sealed.payload);
    ciphertextChanged[12] = (ciphertextChanged[12] ?? 0) ^ 1;
    const tagChanged = Buffer.from(sealed.payload);
    tagChanged[tagChanged.length - 1] = (tagChanged.at(-1) ?? 0) ^ 1;

    expectDecryptError(
      () =>
        openStaticKey(ringA, binding, {
          ...sealed,
          payload: ciphertextChanged,
        }),
      'authentication_failed',
    );
    expectDecryptError(
      () => openStaticKey(ringA, binding, { ...sealed, payload: tagChanged }),
      'authentication_failed',
    );
  });

  it('rejects an unknown key id', () => {
    const sealed = sealPayload(ringA, binding, plaintext);

    expectDecryptError(
      () => openStaticKey(ringA, binding, { ...sealed, keyId: 'unknown' }),
      'unknown_key_id',
    );
  });

  it('opens a payload sealed by the second key in a ring', () => {
    const ringB = parseCredentialKeys([materialB.toString('base64')]);

    const twoKeyRing = parseCredentialKeys([
      materialB.toString('base64'),
      materialA.toString('base64'),
    ]);

    const sealed = sealPayload(ringA, binding, plaintext);

    expect(openStaticKey(twoKeyRing, binding, sealed)).toEqual(plaintext);
    expect(twoKeyRing.primary?.id).toBe(ringB.primary?.id);
  });

  it('a new write uses the first key', () => {
    const ring = parseCredentialKeys([
      materialB.toString('base64'),
      materialA.toString('base64'),
    ]);

    const sealed = sealPayload(ring, binding, plaintext);

    expect(sealed.keyId).toBe(ring.primary?.id);
  });

  it('rejects a static key opened as a Codex login', () => {
    const sealed = sealPayload(ringA, binding, plaintext);

    expectDecryptError(
      () => openCodexLogin(ringA, binding, sealed),
      'unsupported_format',
    );
  });

  it('rejects unsupported payload formats', () => {
    const sealed = sealPayload(ringA, binding, plaintext);

    expectDecryptError(
      () =>
        openStaticKey(ringA, binding, {
          ...sealed,
          payloadFormat: PAYLOAD_FORMAT + 1,
        }),
      'unsupported_format',
    );
  });
});
