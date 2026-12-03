import { type RawProviderEntry } from '../stead-config';
import type {
  HeaderPart,
  RequestHeaderTemplates,
} from '../../models/request-headers';
import { InstanceConfigError } from '@workspace/config-interpolation';
import { ConfiguredCredentialCollector } from '../configured-credentials';
import {
  type LoaderContext,
  asciiCaseFold,
  resolveInterpolatedWithSubstitutions,
} from './primitives';

// ---- Providers + models (providers-and-models-as-code, #167) ------------

/**
 * Resolve `providers[]`: the schema (assertValidRaw, already run) guarantees
 * element shape (required `id`/`type`, closed properties) and typed
 * `raw.providers` accordingly — this resolver owns interpolation of
 * `key`/`baseUrl`/`headers` and duplicate-id rejection. Every error names the
 * entry's `id` and field, never the resolved value (same secret discipline as
 * the scalar loader's `{env:}`/`{path:}` resolution).
 */
const DEFAULT_PROVIDER_HEADERS: Readonly<
  Record<RawProviderEntry['type'], RequestHeaderTemplates>
> = {
  openai: { 'X-Session-Id': [{ session: true }] },
  anthropic: { 'X-Session-Id': [{ session: true }] },
  openrouter: { 'X-Session-Id': [{ session: true }] },
  'opencode-zen': { 'X-Session-Id': [{ session: true }] },
  'openai-responses': { 'X-Session-Id': [{ session: true }] },
  'openai-completions': { 'X-Session-Id': [{ session: true }] },
  'anthropic-messages': { 'X-Session-Id': [{ session: true }] },
  'openai-codex': {},
  'opencode-go': { 'X-Session-Id': [{ session: true }] },
  // A decision call has no Chat session: the lane sends no session header,
  // and the operator may still add literal ones.
  'system-one': {},
  // A rerank call has no Chat session either.
  'cohere-rerank': {},
};

const PROVIDER_HEADER_TOKEN_PATTERN = /\{([A-Za-z][A-Za-z0-9_-]*):([^{}]*)\}/gu;

const PROVIDER_SESSION_TOKEN_PATTERN = /(?<!\{)\{session:id\}/gu;

const PROVIDER_HEADER_PART_PATTERN =
  /(?<!\{)\{session:id\}|(?<!\{)\{credential:([A-Za-z0-9._-]+)\}/gu;

function assertValidProviderHeaderName(name: string, configPath: string): void {
  try {
    new Headers([[name, '']]).get(name);
  } catch {
    throw new InstanceConfigError(`${configPath}: invalid header name`);
  }
}

function assertKnownProviderHeaderTokens(
  raw: string,
  configPath: string,
): void {
  for (const match of raw.matchAll(PROVIDER_HEADER_TOKEN_PATTERN)) {
    const name = match[1];
    const body = match[2];

    if (
      name === 'env' ||
      name === 'path' ||
      (name === 'session' && body === 'id') ||
      (name === 'credential' && /^[A-Za-z0-9._-]+$/u.test(body))
    ) {
      continue;
    }

    throw new InstanceConfigError(
      `${configPath}: unsupported interpolation token`,
    );
  }
}

function assertProviderHeaderNames(
  rawHeaders: Record<string, string | null>,
  headersPath: string,
): void {
  const namesByFold = new Map<string, string>();

  for (const name of Object.keys(rawHeaders)) {
    const headerPath = `${headersPath}.${name}`;
    assertValidProviderHeaderName(name, headerPath);
    const folded = asciiCaseFold(name);
    const prior = namesByFold.get(folded);

    if (prior !== undefined) {
      throw new InstanceConfigError(
        `${headersPath}.${prior} and ${headerPath}: header names collide under ASCII case-folding`,
      );
    }

    namesByFold.set(folded, name);
  }
}

function resolveProviderHeaderValue(
  rawValue: string,
  name: string,
  configPath: string,
  { env, credentials }: LoaderContext,
): ReadonlyArray<HeaderPart> {
  assertKnownProviderHeaderTokens(rawValue, configPath);
  const parts: Array<HeaderPart> = [];
  let offset = 0;

  for (const match of rawValue.matchAll(PROVIDER_HEADER_PART_PATTERN)) {
    const literal = resolveProviderHeaderLiteral(
      rawValue.slice(offset, match.index),
      name,
      configPath,
      env,
      credentials,
    );

    if (literal !== null) parts.push({ literal });
    parts.push(
      match[1] === undefined ? { session: true } : { credential: match[1] },
    );
    offset = match.index + match[0].length;
  }

  const literal = resolveProviderHeaderLiteral(
    rawValue.slice(offset),
    name,
    configPath,
    env,
    credentials,
  );

  if (literal !== null || parts.length === 0) {
    parts.push({ literal: literal ?? '' });
  }

  return parts;
}

function resolveProviderHeaderLiteral(
  raw: string,
  name: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
  credentials: ConfiguredCredentialCollector,
): string | null {
  if (raw.length === 0) return null;
  const result = resolveInterpolatedWithSubstitutions(raw, configPath, env);
  credentials.addSubstitutions(result);

  try {
    new Headers([[name, result.value]]);
  } catch {
    throw new InstanceConfigError(
      `${configPath}: resolved value is not a valid header value`,
    );
  }

  return result.value;
}

export function resolveProviderHeaders(
  providerId: string,
  type: RawProviderEntry['type'],
  rawHeaders: Record<string, string | null> | undefined,
  { env, credentials }: LoaderContext,
): RequestHeaderTemplates {
  const headers: Record<string, ReadonlyArray<HeaderPart>> = {};
  Object.setPrototypeOf(headers, null);
  const headersPath = `providers[${providerId}].headers`;

  if (rawHeaders !== undefined) {
    assertProviderHeaderNames(rawHeaders, headersPath);
  }

  const operatorNames = new Set(
    Object.keys(rawHeaders ?? {}).map(asciiCaseFold),
  );

  for (const [name, value] of Object.entries(DEFAULT_PROVIDER_HEADERS[type])) {
    if (!operatorNames.has(asciiCaseFold(name))) {
      headers[name] = value;
    }
  }

  if (rawHeaders === undefined) return headers;

  for (const [name, rawValue] of Object.entries(rawHeaders)) {
    if (rawValue === null) continue;
    const configPath = `${headersPath}.${name}`;

    assertProviderHeaderSessionAllowed(type, rawValue, configPath);

    headers[name] = resolveProviderHeaderValue(rawValue, name, configPath, {
      env,
      credentials,
    });
  }

  return headers;
}

function assertProviderHeaderSessionAllowed(
  type: RawProviderEntry['type'],
  rawValue: string,
  configPath: string,
): void {
  if (
    (type === 'system-one' || type === 'cohere-rerank') &&
    rawValue.split(PROVIDER_SESSION_TOKEN_PATTERN).length > 1
  ) {
    throw new InstanceConfigError(
      `${configPath}: a ${type} provider has no Chat session, so {session:id} is not allowed`,
    );
  }
}
