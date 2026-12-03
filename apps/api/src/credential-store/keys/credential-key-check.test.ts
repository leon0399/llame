import { parseCredentialKeys } from '../credential-keys';
import { assertKeysCoverStore } from './credential-key-check';

function captureError(action: () => void): Error {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected Error, got ${String(error)}`, { cause: error });
  }

  throw new Error('expected action to throw');
}

describe('assertKeysCoverStore', () => {
  it('allows an empty store without configured keys', () => {
    expect(() =>
      assertKeysCoverStore([], parseCredentialKeys([])),
    ).not.toThrow();
  });

  it('requires a key ring when stored rows use credentials', () => {
    const error = captureError(() =>
      assertKeysCoverStore(
        [{ keyId: 'legacy-id', name: 'production' }],
        parseCredentialKeys([]),
      ),
    );

    expect(error.name).toBe('Error');
    expect(error.message).toBe(
      'credentialStore.keys: required because the store holds Credentials',
    );
  });

  it('reports each name using an unavailable key id', () => {
    const ring = parseCredentialKeys([Buffer.alloc(32, 1).toString('base64')]);

    const error = captureError(() =>
      assertKeysCoverStore(
        [
          { keyId: 'missing-id', name: 'alpha' },
          { keyId: 'missing-id', name: null },
          { keyId: 'missing-id', name: 'beta' },
        ],
        ring,
      ),
    );

    expect(error.name).toBe('Error');
    expect(error.message).toBe(
      'stored Credential key id missing-id used by rows alpha, (unnamed), beta has no configured key in credentialStore.keys',
    );
  });

  it('accepts rows when every referenced key id is configured', () => {
    const values = [
      Buffer.alloc(32, 1).toString('base64'),
      Buffer.alloc(32, 2).toString('base64'),
    ];

    const ring = parseCredentialKeys(values);

    expect(() =>
      assertKeysCoverStore(
        [
          { keyId: ring.primary?.id ?? '', name: null },
          {
            keyId: parseCredentialKeys([values[1] ?? '']).primary?.id ?? '',
            name: 'named',
          },
        ],
        ring,
      ),
    ).not.toThrow();
  });
});
