import { CredentialKeyError, parseCredentialKeys } from './credential-keys';

describe('parseCredentialKeys', () => {
  it('A short key fails startup without including its value', () => {
    const shortKey = Buffer.alloc(16, 7).toString('base64');

    try {
      parseCredentialKeys([shortKey]);
      throw new Error('expected key parsing to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(CredentialKeyError);
      expect(error).toMatchObject({ index: 0, reason: 'not_base64_32_bytes' });
      expect(error).toBeInstanceOf(Error);

      if (error instanceof Error) {
        expect(error.message).toBe('must be base64 of exactly 32 bytes');
      }
    }
  });

  it('rejects garbage', () => {
    expect(() => parseCredentialKeys(['not a key'])).toThrow(
      CredentialKeyError,
    );
  });

  it('derives the key id from the first 8 SHA-256 bytes of the key', () => {
    const ring = parseCredentialKeys([Buffer.alloc(32, 3).toString('base64')]);

    expect(ring.primary?.id).toBe('648aa5c579fb30f3');
  });

  it('rejects a duplicate key id at the later index', () => {
    const value = Buffer.alloc(32, 3).toString('base64');

    let caught: unknown;

    try {
      parseCredentialKeys([value, value]);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CredentialKeyError);
    expect(caught).toMatchObject({ index: 1, reason: 'duplicate_key_id' });
  });

  it('returns no primary key for an empty list', () => {
    const ring = parseCredentialKeys([]);

    expect(ring.primary).toBeNull();
    expect(ring.byId.size).toBe(0);
  });
  it('trims surrounding whitespace before validating key material', () => {
    const value = Buffer.alloc(32, 9).toString('base64');

    expect(parseCredentialKeys([` \n${value}\t `]).primary?.material).toEqual(
      Buffer.alloc(32, 9),
    );
  });

  it('rejects non-canonical base64 and reports the error contract', () => {
    let caught: unknown;

    try {
      parseCredentialKeys([`${Buffer.alloc(32, 4).toString('base64')}!`]);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CredentialKeyError);
    expect(caught).toMatchObject({
      name: 'CredentialKeyError',
      index: 0,
      reason: 'not_base64_32_bytes',
      message: 'must be base64 of exactly 32 bytes',
    });
  });
  it('rejects non-canonical padding bits after base64 decoding', () => {
    const canonical = Buffer.alloc(32).toString('base64');
    const alternatePaddingBits = `${canonical.slice(0, -2)}B=`;

    try {
      parseCredentialKeys([alternatePaddingBits]);
      throw new Error('expected key parsing to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(CredentialKeyError);
      expect(error).toMatchObject({
        name: 'CredentialKeyError',
        index: 0,
        reason: 'not_base64_32_bytes',
        message: 'must be base64 of exactly 32 bytes',
      });
    }
  });
});
