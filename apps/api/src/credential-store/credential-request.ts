import { Logger } from '@nestjs/common';

import type { HeaderPart } from '../models/request-headers';
import { ProviderFailure } from '../models/provider-failure/provider-failure';
import type { CredentialResolver } from './credential-resolver';
import {
  CredentialRefreshUnavailableError,
  CredentialStoreError,
  CredentialUnusableError,
} from './credential-refresh-options';

export type RequestCredential =
  | { readonly kind: 'config'; readonly key: string | null }
  | { readonly kind: 'stored'; readonly name: string };

export type CredentialFetch = typeof fetch & {
  readonly recover: () => Promise<boolean>;
};

type DeferredHeader = {
  readonly name: string;
  readonly parts: ReadonlyArray<HeaderPart>;
};

type CredentialFetchInput = {
  readonly base: typeof fetch;
  readonly resolver: CredentialResolver | null;
  readonly credential: RequestCredential;
  readonly authorize: (headers: Headers, key: string) => void;
  readonly deferredHeaders?: ReadonlyArray<DeferredHeader>;
  readonly sessionId?: string | null;
};

type PreparedHeaders = {
  readonly headers: Headers;
  readonly key: string | null;
};

const logger = new Logger('CredentialRequest');

export function credentialFailure(error: unknown): ProviderFailure | undefined {
  if (error instanceof CredentialUnusableError) {
    logger.warn(
      `Credential ${error.credentialName} is unusable; run pnpm --filter api credential:import ${error.credentialName}`,
    );

    return new ProviderFailure(
      `Credential \`${error.credentialName}\` needs a new login by the operator.`,
      { code: 'auth' },
    );
  }

  if (error instanceof CredentialRefreshUnavailableError) {
    return new ProviderFailure('Credential refresh is unavailable.', {
      code: 'unreachable',
    });
  }

  return undefined;
}

export function createCredentialFetch(
  input: CredentialFetchInput,
): CredentialFetch {
  let lastSent: string | null = null;

  const fetcher: typeof fetch = async (
    request: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    lastSent = null;
    const prepared = await prepareHeaders(input, request, init);
    lastSent = prepared.key;

    return input.base(request, { ...init, headers: prepared.headers });
  };

  const recover = async (): Promise<boolean> => {
    if (input.credential.kind !== 'stored' || lastSent === null) return false;

    try {
      const result = await resolver(input).recover(
        input.credential.name,
        'api-key',
        lastSent,
      );

      return result !== null;
    } catch (error) {
      throw mapResolverError(error);
    }
  };

  return Object.assign(fetcher, { recover });
}

async function prepareHeaders(
  input: CredentialFetchInput,
  request: RequestInfo | URL,
  init?: RequestInit,
): Promise<PreparedHeaders> {
  const headers = new Headers(
    request instanceof Request ? request.headers : undefined,
  );

  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  const key = await requestKey(input);

  if (key === null) {
    headers.delete('authorization');
    headers.delete('x-api-key');
  } else input.authorize(headers, key);

  for (const header of input.deferredHeaders ?? []) {
    try {
      const value = await renderHeader(input, header.parts);

      if (value.length === 0) headers.delete(header.name);
      else headers.set(header.name, value);
    } catch (error) {
      throw mapResolverError(error);
    }
  }

  return { headers, key };
}

async function requestKey(input: CredentialFetchInput): Promise<string | null> {
  if (input.credential.kind === 'config') return input.credential.key;

  try {
    const resolved = await resolver(input).resolve(
      input.credential.name,
      'api-key',
    );

    if (resolved.kind !== 'api-key') {
      throw new CredentialStoreError(
        new Error('Stored Credential has the wrong kind'),
      );
    }

    return resolved.key;
  } catch (error) {
    throw mapResolverError(error);
  }
}

function resolver(input: CredentialFetchInput): CredentialResolver {
  if (input.resolver === null)
    throw new Error('A stored Credential requires a CredentialResolver');

  return input.resolver;
}

async function renderHeader(
  input: CredentialFetchInput,
  parts: ReadonlyArray<HeaderPart>,
): Promise<string> {
  const values: Array<string> = [];

  for (const part of parts) {
    if ('literal' in part) values.push(part.literal);
    else if ('session' in part) values.push(input.sessionId ?? '');
    else {
      const resolved = await resolver(input).resolve(
        part.credential,
        'api-key',
      );

      if (resolved.kind !== 'api-key') {
        throw new CredentialStoreError(
          new Error('Header Credential has the wrong kind'),
        );
      }

      values.push(resolved.key);
    }
  }

  return values.join('');
}

function mapResolverError(error: unknown): Error {
  const failure = credentialFailure(error);

  if (failure !== undefined) return failure;

  if (error instanceof CredentialStoreError) return error;

  if (error instanceof Error) return error;

  return new Error('Credential request failed');
}
