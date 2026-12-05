import {
  type AnthropicMessagesProviderConfig,
  type OpenAICodexProviderConfig,
  type OpenAICompletionsProviderConfig,
  type OpenAIResponsesProviderConfig,
  type OpenCodeGoProviderConfig,
  type ProviderConfig,
  type SystemOneProviderConfig,
  type RawProviderEntry,
  type RawInstanceConfig,
} from '../stead-config';
import type { VendorProviderConfig } from '../provider-routing';
import {
  COHERE_DEFAULT_BASE_URL,
  type CohereRerankProviderConfig,
} from '../tool-config/rerank-config';
import { InstanceConfigError } from '@workspace/config-interpolation';
import { isString } from '@workspace/runtime-safety';
import {
  type LoaderContext,
  requireNonBlankString,
  resolveNullableString,
  resolveOptionalNonBlankString,
} from './primitives';
import { resolveProviderHeaders } from './provider-headers';

export function resolveProviders(
  raw: RawInstanceConfig | undefined,
  { env, credentials }: LoaderContext,
): Array<ProviderConfig> {
  const entries = raw?.providers ?? [];
  const seenIds = new Set<string>();

  return entries.map((entry) => {
    if (seenIds.has(entry.id)) {
      throw new InstanceConfigError(
        `providers: duplicate provider id "${entry.id}"`,
      );
    }

    seenIds.add(entry.id);

    switch (entry.type) {
      case 'openai':
      case 'anthropic':
      case 'openrouter':
      case 'opencode-zen':
        return resolveVendorProvider(entry, { env, credentials });
      case 'openai-responses':
        return resolveOpenAIResponsesProvider(entry, { env, credentials });
      case 'openai-completions':
        return resolveOpenAICompletionsProvider(entry, { env, credentials });
      case 'anthropic-messages':
        return resolveAnthropicMessagesProvider(entry, { env, credentials });
      case 'openai-codex':
        return resolveCodexProvider(entry, { env, credentials });
      case 'opencode-go':
        return resolveOpenCodeGoProvider(entry, { env, credentials });
      case 'system-one':
        return resolveSystemOneProvider(entry, { env, credentials });
      case 'cohere-rerank':
        return resolveCohereRerankProvider(entry, { env, credentials });
    }
  });
}

function resolveCredentialName(entry: {
  id: string;
  credential?: unknown;
}): string | null {
  if (entry.credential === undefined) return null;

  if (
    isString(entry.credential) &&
    entry.credential.trim().length > 0 &&
    !/[{}]/u.test(entry.credential)
  )
    return entry.credential;
  throw new InstanceConfigError(
    `providers[${entry.id}].credential: must be a nonblank name`,
  );
}

type ResolvedProviderAuth = {
  key: string | null;
  credential: string | null;
};

function resolveKeyOrCredential(
  entry: {
    id: string;
    key?: unknown;
    credential?: unknown;
  },
  { env, credentials }: LoaderContext,
): ResolvedProviderAuth {
  const credential = resolveCredentialName(entry);

  return {
    credential,
    key:
      credential === null
        ? requireNonBlankString(
            `providers[${entry.id}].key`,
            entry.key,
            env,
            credentials.onSecret,
          )
        : null,
  };
}

function resolveVendorProvider(
  entry: Extract<RawProviderEntry, { type: VendorProviderConfig['type'] }>,
  { env, credentials }: LoaderContext,
): VendorProviderConfig {
  const credential = resolveCredentialName(entry);

  return {
    id: entry.id,
    type: entry.type,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    key: resolveNullableString({
      configPath: `providers[${entry.id}].key`,
      present: entry.key !== undefined,
      raw: entry.key,
      env,
      onResolved: credentials.onSecret,
    }),
    credential,
    baseUrl: resolveOptionalNonBlankString({
      configPath: `providers[${entry.id}].baseUrl`,
      raw: entry.baseUrl,
      env,
    }),
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

function resolveOpenAIResponsesProvider(
  entry: Extract<RawProviderEntry, { type: 'openai-responses' }>,
  { env, credentials }: LoaderContext,
): OpenAIResponsesProviderConfig {
  const credential = resolveCredentialName(entry);

  return {
    id: entry.id,
    type: entry.type,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    key: resolveNullableString({
      configPath: `providers[${entry.id}].key`,
      present: entry.key !== undefined,
      raw: entry.key,
      env,
      onResolved: credentials.onSecret,
    }),
    credential,
    baseUrl: resolveNullableString({
      configPath: `providers[${entry.id}].baseUrl`,
      present: entry.baseUrl !== undefined,
      raw: entry.baseUrl,
      env,
    }),
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

/**
 * `baseUrl` is schema-required AND must survive interpolation nonblank: the
 * completions adapter has no default endpoint, so an empty resolution fails
 * boot naming the entry and the field rather than surfacing later as a
 * request against the wrong host.
 */
function resolveOpenAICompletionsProvider(
  entry: Extract<RawProviderEntry, { type: 'openai-completions' }>,
  { env, credentials }: LoaderContext,
): OpenAICompletionsProviderConfig {
  const credential = resolveCredentialName(entry);

  return {
    id: entry.id,
    type: entry.type,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    key: resolveNullableString({
      configPath: `providers[${entry.id}].key`,
      present: entry.key !== undefined,
      raw: entry.key,
      env,
      onResolved: credentials.onSecret,
    }),
    credential,
    baseUrl: requireNonBlankString(
      `providers[${entry.id}].baseUrl`,
      entry.baseUrl,
      env,
    ),
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

/**
 * Messages-wire variant (anthropic-provider D2/D3): shape mirrors
 * `openai-responses` — an optional `baseUrl` that defaults to the Anthropic
 * API (`null`), an optional credential that resolves to keyless (`null`),
 * and no endpoint contact at boot. Both travel to the client exactly as
 * authored: the client always passes an explicit base URL and the same
 * non-empty placeholder for keyless mode. `baseUrl` is fail-closed when
 * present — only omission or explicit `null` selects the Anthropic default,
 * so a configured endpoint that resolves blank aborts boot instead of
 * silently pairing the configured credential with the public Anthropic API.
 */
function resolveAnthropicMessagesProvider(
  entry: Extract<RawProviderEntry, { type: 'anthropic-messages' }>,
  { env, credentials }: LoaderContext,
): AnthropicMessagesProviderConfig {
  const credential = resolveCredentialName(entry);

  return {
    id: entry.id,
    type: entry.type,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    key: resolveNullableString({
      configPath: `providers[${entry.id}].key`,
      present: entry.key !== undefined,
      raw: entry.key,
      env,
      onResolved: credentials.onSecret,
    }),
    credential,
    baseUrl: resolveOptionalNonBlankString({
      configPath: `providers[${entry.id}].baseUrl`,
      raw: entry.baseUrl,
      env,
    }),
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

function resolveCodexProvider(
  entry: Extract<RawProviderEntry, { type: 'openai-codex' }>,
  { env, credentials }: LoaderContext,
): OpenAICodexProviderConfig {
  const credentialName = resolveCredentialName(entry);

  if (credentialName === null) {
    throw new InstanceConfigError(
      `providers[${entry.id}].credential: must be a nonblank name`,
    );
  }

  return {
    id: entry.id,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    type: entry.type,
    credential: credentialName,
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

/**
 * Go-subscription variant (opencode-go-provider D1): either `key` or
 * `credential` is required because the gateway authenticates every request. An
 * inline key must survive interpolation nonblank. The destination is fixed in
 * the client (models/opencode-go-model-client.ts), so no endpoint field is
 * resolved or stored here and none can move a request.
 */
function resolveOpenCodeGoProvider(
  entry: Extract<RawProviderEntry, { type: 'opencode-go' }>,
  { env, credentials }: LoaderContext,
): OpenCodeGoProviderConfig {
  const { key, credential } = resolveKeyOrCredential(entry, {
    env,
    credentials,
  });

  return {
    id: entry.id,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    type: entry.type,
    key,
    credential,
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

/**
 * Decision-lane variant (experimental): `key` or `credential` and the
 * destination are required because the wire authenticates every request. An
 * inline key and the base URL must resolve nonblank. The client appends
 * `/systemone` to the resolved base.
 */
function resolveSystemOneProvider(
  entry: Extract<RawProviderEntry, { type: 'system-one' }>,
  { env, credentials }: LoaderContext,
): SystemOneProviderConfig {
  const { key, credential } = resolveKeyOrCredential(entry, {
    env,
    credentials,
  });

  return {
    id: entry.id,
    type: entry.type,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    key,
    credential,
    baseUrl: requireNonBlankString(
      `providers[${entry.id}].baseUrl`,
      entry.baseUrl,
      env,
    ),
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

/**
 * Rerank variant: `key` may be absent or resolve blank (keyless), which is
 * valid only with an explicit `baseUrl`, so a keyless entry never reaches the
 * Cohere API. `baseUrl` is fail-closed when present: a configured endpoint
 * that resolves blank never silently pairs the credential with api.cohere.com.
 */
function resolveCohereRerankProvider(
  entry: Extract<RawProviderEntry, { type: 'cohere-rerank' }>,
  { env, credentials }: LoaderContext,
): CohereRerankProviderConfig {
  const credential = resolveCredentialName(entry);

  const baseUrl = resolveOptionalNonBlankString({
    configPath: `providers[${entry.id}].baseUrl`,
    raw: entry.baseUrl,
    env,
  });

  const key = resolveNullableString({
    configPath: `providers[${entry.id}].key`,
    present: entry.key !== undefined,
    raw: entry.key,
    env,
    onResolved: credentials.onSecret,
  });

  assertCohereCredential(entry.id, key, credential, baseUrl);

  return {
    id: entry.id,
    type: entry.type,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    key,
    credential,
    baseUrl: baseUrl ?? COHERE_DEFAULT_BASE_URL,
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

function assertCohereCredential(
  providerId: string,
  key: string | null,
  credential: string | null,
  baseUrl: string | null,
): void {
  if (key !== null || credential !== null || baseUrl !== null) return;
  throw new InstanceConfigError(
    `providers[${providerId}].key: must resolve to a nonblank string unless baseUrl is set`,
  );
}
