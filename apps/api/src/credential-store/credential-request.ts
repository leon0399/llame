import { Logger } from '@nestjs/common';
import type { ProviderConfig } from '../instance-config/llame-config';
import type {
  HeaderPart,
  RenderedRequestHeaders,
} from '../models/request-headers';
import { ProviderFailure } from '../models/provider-failure/provider-failure';
import type {
  CredentialResolver,
  ResolvedCredential,
} from './credential-resolver';
import {
  CredentialRefreshUnavailableError,
  CredentialStoreError,
  CredentialUnusableError,
} from './credential-refresh-options';

export type CredentialResolverPort = Pick<
  CredentialResolver,
  'resolve' | 'recover'
>;

export type RequestCredential =
  | { readonly kind: 'config'; readonly key: string | null }
  | { readonly kind: 'stored'; readonly name: string }
  | { readonly kind: 'codex'; readonly name: string };

export function requestCredentialOf(
  provider: ProviderConfig,
): RequestCredential {
  if (provider.type === 'openai-codex')
    return { kind: 'codex', name: provider.credential };

  return provider.credential !== null
    ? { kind: 'stored', name: provider.credential }
    : { kind: 'config', key: provider.key };
}

export function bearerAuthorization(headers: Headers, key: string): void {
  headers.set('authorization', `Bearer ${key}`);
}

export function deferredRenderedHeaders(
  rendered: RenderedRequestHeaders,
): ReadonlyArray<DeferredHeader> {
  return [
    ...rendered.deferred,
    ...Object.entries(rendered.headers).map(([name, literal]) => ({
      name,
      parts: [{ literal }],
    })),
  ];
}

/**
 * The headers a chat wire's credential fetch writes on each send: every header
 * with a Credential part, and the operator's literal auth headers, which must
 * win over the provider key the fetch sets.
 */
export function deferredAuthenticationHeaders(
  rendered: RenderedRequestHeaders,
): ReadonlyArray<DeferredHeader> {
  return deferredRenderedHeaders(rendered).filter(({ name, parts }) => {
    const normalized = name.toLowerCase();

    return (
      parts.some((part) => 'credential' in part) ||
      normalized === 'authorization' ||
      normalized === 'x-api-key'
    );
  });
}

export type CredentialFetch = typeof fetch & {
  readonly recover: () => Promise<boolean>;
};

type DeferredHeader = {
  readonly name: string;
  readonly parts: ReadonlyArray<HeaderPart>;
};

type CredentialFetchInput = {
  readonly base: typeof fetch;
  readonly resolver: CredentialResolverPort | null;
  readonly credential: RequestCredential;
  readonly authorize: (headers: Headers, key: string) => void;
  readonly deferredHeaders?: ReadonlyArray<DeferredHeader>;
  readonly sessionId?: string | null;
};

type SentCredential = {
  readonly name: string;
  readonly kind: 'api-key' | 'openai-codex';
  readonly value: string;
};

type PreparedHeaders = {
  readonly headers: Headers;
  readonly sent: ReadonlyArray<SentCredential>;
};

const logger = new Logger('CredentialRequest');

export function credentialFailure(error: unknown): ProviderFailure | undefined {
  if (error instanceof CredentialUnusableError) {
    logger.warn(
      `Credential ${error.credentialName} needs login; run pnpm --filter api credential:login ${error.credentialName}`,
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
  let lastSent: ReadonlyArray<SentCredential> = [];

  const fetcher: typeof fetch = async (
    request: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    lastSent = [];

    const prepared = await prepareHeaders(input, request, init).catch(
      (error: unknown) => {
        throw mapResolverError(error);
      },
    );

    lastSent = prepared.sent;

    return input.base(request, { ...init, headers: prepared.headers });
  };

  const recover = async (): Promise<boolean> => {
    if (lastSent.length === 0) return false;

    try {
      let changed = false;

      for (const sent of lastSent) {
        const result = await resolver(input).recover(
          sent.name,
          sent.kind,
          sent.value,
        );

        changed ||= result !== null;
      }

      return changed;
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
  const sent: Array<SentCredential> = [];
  const resolved = await requestCredential(input, sent);

  const key =
    resolved?.kind === 'openai-codex'
      ? resolved.accessToken
      : (resolved?.key ?? null);

  if (resolved?.kind === 'openai-codex') {
    headers.set('authorization', `Bearer ${resolved.accessToken}`);
    headers.set('ChatGPT-Account-ID', resolved.accountId);
  } else if (key === null) {
    headers.delete('authorization');
    headers.delete('x-api-key');
  } else input.authorize(headers, key);

  for (const header of input.deferredHeaders ?? []) {
    const value = await renderHeader(input, header.parts, sent);

    if (value.length === 0) headers.delete(header.name);
    else headers.set(header.name, value);
  }

  return { headers, sent };
}

async function requestCredential(
  input: CredentialFetchInput,
  sent: Array<SentCredential>,
): Promise<
  ResolvedCredential | { readonly kind: 'api-key'; readonly key: string } | null
> {
  if (input.credential.kind === 'config')
    return input.credential.key === null
      ? null
      : { kind: 'api-key', key: input.credential.key };

  const kind = input.credential.kind === 'codex' ? 'openai-codex' : 'api-key';

  try {
    const resolved = await resolver(input).resolve(input.credential.name, kind);

    if (resolved.kind !== kind)
      throw new CredentialStoreError(
        new Error('Stored Credential has the wrong kind'),
      );

    sent.push({
      name: input.credential.name,
      kind,
      value:
        resolved.kind === 'openai-codex' ? resolved.accessToken : resolved.key,
    });

    return resolved;
  } catch (error) {
    throw mapResolverError(error);
  }
}

function resolver(input: CredentialFetchInput): CredentialResolverPort {
  if (input.resolver === null)
    throw new Error('A managed Credential requires a CredentialResolver');

  return input.resolver;
}

async function renderHeader(
  input: CredentialFetchInput,
  parts: ReadonlyArray<HeaderPart>,
  sent: Array<SentCredential>,
): Promise<string> {
  const values: Array<string> = [];

  for (const part of parts) {
    if ('literal' in part) values.push(part.literal);
    else if ('session' in part) values.push(input.sessionId ?? '');
    else values.push(await resolveApiKey(input, part.credential, sent));
  }

  return values.join('');
}

async function resolveApiKey(
  input: CredentialFetchInput,
  name: string,
  sent: Array<SentCredential>,
): Promise<string> {
  try {
    const resolved = await resolver(input).resolve(name, 'api-key');

    if (resolved.kind !== 'api-key')
      throw new CredentialStoreError(
        new Error('Stored Credential has the wrong kind'),
      );

    sent.push({ name, kind: 'api-key', value: resolved.key });

    return resolved.key;
  } catch (error) {
    throw mapResolverError(error);
  }
}

function mapResolverError(error: unknown): Error {
  const failure = credentialFailure(error);

  if (failure !== undefined) return failure;

  if (error instanceof Error) return error;

  return new Error('Credential request failed');
}
