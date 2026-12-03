import { type RawProviderEntry } from '../stead-config';
import {
  InstanceConfigError,
  InterpolationError,
  interpolateStringWithSubstitutions,
  type InterpolationResult,
} from '@workspace/config-interpolation';
import { ConfiguredCredentialCollector } from '../configured-credentials';
import {
  isNumber,
  isRecord,
  isString,
  type UnknownRecord,
} from '@workspace/runtime-safety';

/**
 * What a resolver needs from the load: the environment the loader was given,
 * and the credential set it collects as it resolves. Bundling them keeps each
 * resolver's arity at its pre-credential-set value.
 */
export type LoaderContext = {
  readonly env: NodeJS.ProcessEnv;
  readonly credentials: ConfiguredCredentialCollector;
};

export const INTERPOLATION_TOKEN_SYNTAX = /\{(?:env|path):/u;

/**
 * Rewrite ajv's positional `/models/0/...` (and `/providers/0/...`) into
 * `/models[<id>]/...` (`/providers[<id>]/...`).
 *
 * Every hand-written `models[]`/`providers[]` failure already names the
 * entry id, and an operator editing a long catalog reads an id far faster
 * than an ordinal. Falls back to the raw path whenever the id is not a
 * usable string — the entry being reported may be exactly the one whose
 * `id` is missing.
 *
 * Returns ajv's path unchanged for anything else, INCLUDING the empty root
 * path: each caller applies its own default for that, because the two want
 * different ones ('' for an additionalProperties base, '/' for a message).
 */
export function describeInstancePath(
  instancePath: string,
  raw: UnknownRecord,
): string {
  const match =
    /^\/(?<collection>models|providers)\/(?<index>\d+)(?<rest>\/.*)?$/.exec(
      instancePath,
    );

  if (!match) {
    return instancePath;
  }

  const collection: unknown =
    match.groups?.collection === 'providers' ? raw.providers : raw.models;

  if (!Array.isArray(collection)) {
    return instancePath;
  }

  // Annotated `unknown`, not inferred: `Array.isArray` narrows to `any[]`, so
  // indexing it would hand the rest of this function an unchecked `any`.
  const entry: unknown = collection[Number(match.groups?.index)];
  const id = isRecord(entry) ? entry.id : undefined;

  return isString(id) && id.length > 0
    ? `/${match.groups?.collection}[${id}]${match.groups?.rest ?? ''}`
    : instancePath;
}

// ---- Per-leaf presence + resolution -------------------------------------

type Leaf = { present: boolean; raw: unknown };

export function readLeaf(
  raw: UnknownRecord | undefined,
  group: string,
  key: string,
): Leaf {
  if (!raw) {
    return { present: false, raw: undefined };
  }

  const groupValue = raw[group];

  if (!isRecord(groupValue)) {
    return { present: false, raw: undefined };
  }

  if (!Object.hasOwn(groupValue, key)) {
    return { present: false, raw: undefined };
  }

  return { present: true, raw: groupValue[key] };
}

/** Resolve a string interpolation, translating a failure into a config-path-scoped, value-free error. */
export function resolveInterpolatedString(
  raw: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
): string {
  return resolveInterpolatedWithSubstitutions(raw, configPath, env).value;
}

/**
 * As {@link resolveInterpolatedString}, but also reports each token's resolved
 * value so a credential-bearing field can collect exactly what it
 * resolved to.
 */
export function resolveInterpolatedWithSubstitutions(
  raw: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
): InterpolationResult {
  try {
    return interpolateStringWithSubstitutions(raw, env);
  } catch (error) {
    if (error instanceof InterpolationError) {
      if (error.message.startsWith('JSON pointer ')) {
        throw new InstanceConfigError(`${configPath}: interpolation failed`);
      }

      throw new InstanceConfigError(`${configPath}: ${error.message}`);
    }

    throw error;
  }
}

export function resolveNullableString(opts: {
  configPath: string;
  present: boolean;
  raw: unknown;
  env: NodeJS.ProcessEnv;
  /** Receives the resolved tokens of a field that names a credential. */
  onResolved?: (result: InterpolationResult) => void;
}): string | null {
  const { configPath, present, raw, env, onResolved } = opts;

  if (!present || raw === null) {
    // Absent (or explicit null) = unset. The environment reaches config ONLY
    // through {env:...} interpolation tokens in the file — there is no bare
    // env-var fallback (D5).
    return null;
  }

  if (!isString(raw)) {
    throw new InstanceConfigError(`${configPath}: must be a string`);
  }

  const result = resolveInterpolatedWithSubstitutions(raw, configPath, env);
  const resolved = result.value.trim();

  // Empty (or whitespace-only) resolution on a nullable key means unset.
  // Trimmed so InstanceConfigService.config hands out one normalized shape.
  if (resolved === '') return null;
  onResolved?.(result);

  return resolved;
}

/**
 * Resolve one numeric setting: absent leaves take the built-in default,
 * everything else is read by the raw value's shape. `min` is an inclusive
 * lower bound (default 1) enforced AFTER interpolation, so an `{env:...}`
 * token that resolves below it fails with a clear config error — the JSON
 * Schema's `minimum` only constrains the literal-integer branch of a
 * `…OrToken` $def, never the token string (e.g. pg-boss's hard 10s
 * `heartbeatSeconds` floor).
 */
export function resolveNumeric(opts: {
  configPath: string;
  present: boolean;
  raw: unknown;
  builtInDefault: number | null;
  nullable: boolean;
  env: NodeJS.ProcessEnv;
  min?: number;
  max?: number;
}): number | null {
  const { configPath, present, raw, builtInDefault, nullable, env, min, max } =
    opts;

  if (!present) {
    // Absent from the file = the built-in default. The environment reaches
    // config ONLY through {env:...} interpolation tokens in the file — there
    // is no bare env-var fallback (D5).
    return builtInDefault;
  }

  // A nullable setting resolves explicit null to "unset"; a required one
  // rejects it. ajv's raw-shape validation already rejects `null` on the
  // non-nullable settings, so this is defense-in-depth in case the schema and
  // this map ever drift.
  if (raw === null) {
    if (!nullable) {
      throw new InstanceConfigError(
        `${configPath}: must not be null (not a nullable setting)`,
      );
    }

    return null;
  }

  if (isNumber(raw)) {
    assertPositiveInteger(raw, configPath, min, max);

    return raw;
  }

  // Schema validation already guaranteed `raw` is a whole-value
  // {env:...}/{path:...} token string at this point; re-check at runtime
  // rather than trust that guarantee silently.
  if (!isString(raw)) {
    throw new InstanceConfigError(
      `${configPath}: must be a number or a {env:}/{path:} token string`,
    );
  }

  return resolveNumericFromToken(raw, { configPath, env, nullable, min, max });
}

/** The {env:}/{path:} token-string branch of `resolveNumeric` — resolved,
 *  parsed, and range-checked separately from the already-a-number and
 *  explicit-null branches above it. */
function resolveNumericFromToken(
  raw: string,
  opts: {
    configPath: string;
    env: NodeJS.ProcessEnv;
    nullable: boolean;
    min?: number;
    max?: number;
  },
): number | null {
  const { configPath, env, nullable, min, max } = opts;
  const resolved = resolveInterpolatedString(raw, configPath, env);

  if (resolved.trim() === '') {
    if (nullable) {
      return null;
    }

    throw new InstanceConfigError(
      `${configPath}: resolved to an empty value, which is not a valid number`,
    );
  }

  const n = Number(resolved);

  if (!Number.isFinite(n)) {
    throw new InstanceConfigError(
      `${configPath}: interpolated value does not resolve to a valid number`,
    );
  }

  assertPositiveInteger(n, configPath, min, max);

  return n;
}

/**
 * Narrows `resolveNumeric`'s `number | null` result for a call site that
 * passed `nullable: false`. `resolveNumeric` itself can still return
 * `builtInDefault` verbatim when the leaf is absent, so its return type
 * stays honest as `number | null` — this is the runtime check for callers
 * that know their own `builtInDefault` is never `null`. A `null` here means
 * that local invariant broke, not an operator config problem.
 */
export function requireResolvedNumber(
  value: number | null,
  configPath: string,
): number {
  if (value === null) {
    throw new InstanceConfigError(
      `${configPath}: internal error — expected a resolved number`,
    );
  }

  return value;
}

export function isStringArray(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every(isString);
}

/**
 * Positivity/integer bound for every numeric setting (literal or
 * interpolated-and-coerced): a file that says `"timeoutSeconds": -5` is
 * exactly the misconfiguration this feature exists to catch at boot, so it
 * fails loud rather than falling back.
 */
function assertPositiveInteger(
  n: number,
  configPath: string,
  min = 1,
  max?: number,
): void {
  if (!Number.isInteger(n) || n < min || (max !== undefined && n > max)) {
    if (max !== undefined && Number.isInteger(n) && n > max) {
      throw new InstanceConfigError(
        `${configPath}: must be an integer <= ${max}`,
      );
    }

    throw new InstanceConfigError(
      min === 1
        ? `${configPath}: must be a positive integer`
        : `${configPath}: must be an integer >= ${min}`,
    );
  }
}

export function asciiCaseFold(value: string): string {
  return value.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase());
}

type RawProviderKey = Extract<RawProviderEntry, { key?: unknown }>['key'];

/**
 * One optional positive-integer leaf: absent stays absent, otherwise the
 * shared literal-or-whole-value-token resolution, bounded after
 * interpolation.
 */
export function resolveOptionalPositiveInteger(
  configPath: string,
  raw: number | string | undefined,
  env: NodeJS.ProcessEnv,
): number | undefined {
  if (raw === undefined) return undefined;

  return requireResolvedNumber(
    resolveNumeric({
      configPath,
      present: true,
      raw,
      builtInDefault: null,
      nullable: false,
      env,
    }),
    configPath,
  );
}

/**
 * Resolve a setting that is schema-required and must survive interpolation
 * nonblank — the Codex credentials, the Go subscription key, and the
 * completions `baseUrl`. The error names the config path, never the resolved
 * value.
 */
export function requireNonBlankString(
  configPath: string,
  raw: RawProviderKey,
  env: NodeJS.ProcessEnv,
  onResolved?: (result: InterpolationResult) => void,
): string {
  const value = resolveNullableString({
    configPath,
    present: true,
    raw,
    env,
    onResolved,
  });

  if (value === null) {
    throw new InstanceConfigError(
      `${configPath}: must resolve to a nonblank string`,
    );
  }

  return value;
}

/**
 * Resolve a reference that is compared byte-for-byte against another resolved
 * setting: `{env:...}`/`{path:...}` tokens interpolate exactly as they do
 * everywhere else, but the resolved value is never trimmed. `models[].id` and
 * a model's `reasoning.effortLevels[].value` are stored exactly as written, so
 * a reference of `" edge "` must not name `edge`. Only the blank check looks
 * past surrounding whitespace, because an empty reference is still a config
 * error. The error names the config path, never the resolved value.
 */
export function requireByteExactString(
  configPath: string,
  raw: string,
  env: NodeJS.ProcessEnv,
): string {
  const value = resolveInterpolatedString(raw, configPath, env);

  if (value.trim() === '') {
    throw new InstanceConfigError(
      `${configPath}: must resolve to a nonblank string`,
    );
  }

  return value;
}

/**
 * Resolve an optional setting whose absence and explicit `null` both mean
 * "unset" (the client's own default) while a present value must survive
 * interpolation nonblank. Deliberately NOT `resolveNullableString`: collapsing
 * a configured-but-blank value to `null` would silently fall back to that
 * default — for the Messages `baseUrl` it would pair the still-configured
 * gateway credential with the public Anthropic API. The error names the
 * config path, never the resolved value.
 */
export function resolveOptionalNonBlankString(opts: {
  configPath: string;
  raw: unknown;
  env: NodeJS.ProcessEnv;
  onResolved?: (result: InterpolationResult) => void;
}): string | null {
  const { configPath, raw, env, onResolved } = opts;

  if (raw === undefined || raw === null) {
    return null;
  }

  if (!isString(raw)) {
    throw new InstanceConfigError(`${configPath}: must be a string`);
  }

  return requireNonBlankString(configPath, raw, env, onResolved);
}

/**
 * Reject interpolation syntax in every string of an opaque JSON value, nested
 * objects and arrays included. The diagnostic names the config path only: a
 * `providerOptions` value may be anything, so it is never echoed back.
 */
export function assertNoInterpolationSyntax(
  value: unknown,
  configPath: string,
): void {
  if (isString(value)) {
    if (INTERPOLATION_TOKEN_SYNTAX.test(value)) {
      throw new InstanceConfigError(
        `${configPath}: provider options must not contain {env:...}/{path:...} interpolation syntax`,
      );
    }

    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoInterpolationSyntax(item, configPath);
    }

    return;
  }

  if (isRecord(value)) {
    for (const nested of Object.values(value)) {
      assertNoInterpolationSyntax(nested, configPath);
    }
  }
}
