import {
  type ProviderConfig,
  type RawInstanceConfig,
  type RawModelEntry,
} from '../stead-config';
import { resolveModelWire } from '../provider-routing';
import { InstanceConfigError } from '@workspace/config-interpolation';
import { createModelPromptLoader } from '../prompt-loader';
import {
  resolveBillingMode,
  type EffortLevel,
  type ModelReasoning,
  type SystemModelCatalogEntry,
} from '../../models/model-catalog';
import { ROLE_SIGN } from '../../models/model-selector';
import {
  type ProviderOptionRecord,
  isProviderOptionRecord,
} from '../../models/provider-options';
import { isString } from '@workspace/runtime-safety';
import {
  assertNoInterpolationSyntax,
  requireResolvedNumber,
  resolveNumeric,
} from './primitives';

/** Shared across every `models[]` entry in one `resolveModels` call —
 *  `seenIds` is mutated in place to detect a duplicate id across entries. */
type ModelResolutionContext = {
  readonly env: NodeJS.ProcessEnv;
  readonly providersById: ReadonlyMap<string, ProviderConfig>;
  readonly promptLoader: ReturnType<typeof createModelPromptLoader>;
  readonly seenIds: Set<string>;
};

function resolveContextWindowTokens(
  modelId: string,
  // eslint-disable-next-line anti-slop/no-unknown-parameters -- passed straight through to `resolveNumeric`, which validates it via its own `present`/`raw` shape checks; not itself a validating check.
  raw: unknown,
  env: NodeJS.ProcessEnv,
): number {
  return requireResolvedNumber(
    resolveNumeric({
      configPath: `models[${modelId}].contextWindowTokens`,
      present: true,
      raw,
      builtInDefault: null,
      nullable: false,
      env,
    }),
    `models[${modelId}].contextWindowTokens`,
  );
}

/**
 * Resolve one optional per-model numeric setting (`compactionThresholdTokens`,
 * `maxOutputTokens`, `firstTokenTimeoutSeconds`): absent stays absent,
 * otherwise the shared literal-or-whole-value-token resolution with the
 * positive-integer bound applied after interpolation — exactly like
 * `contextWindowTokens`.
 */
function resolveOptionalModelNumber(
  entry: RawModelEntry,
  field:
    | 'compactionThresholdTokens'
    | 'maxOutputTokens'
    | 'firstTokenTimeoutSeconds',
  env: NodeJS.ProcessEnv,
): number | undefined {
  const raw = entry[field];

  if (raw === undefined) return undefined;
  const configPath = `models[${entry.id}].${field}`;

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
 * Retain one entry's `providerOptions` verbatim. The published schema
 * constrains only that it is a JSON object; `isProviderOptionRecord` proves
 * it is one at every depth here, at the point the parsed file crosses into
 * `ProviderOptionRecord` (defense-in-depth, like every other resolver's own
 * narrowing — a JSONC parse cannot produce a non-JSON value), and any
 * `{env:…}`/`{path:…}` syntax at any depth fails boot BEFORE resolution — no
 * interpolated secret can reach a request option. No key or value is
 * otherwise inspected: those vocabularies belong to the provider and change
 * between releases.
 */
function resolveProviderOptions(
  entry: RawModelEntry,
): ProviderOptionRecord | undefined {
  const raw = entry.providerOptions;

  if (raw === undefined) return undefined;
  const configPath = `models[${entry.id}].providerOptions`;

  if (!isProviderOptionRecord(raw)) {
    throw new InstanceConfigError(`${configPath}: must be a JSON object`);
  }

  assertNoInterpolationSyntax(raw, configPath);

  return raw;
}

function assertValidModelEntry(
  entry: RawModelEntry,
  context: ModelResolutionContext,
): ProviderConfig {
  const { providersById, seenIds } = context;

  // A leading sign names a model role, never a model, so an id carrying it
  // could shadow a role selector. The schema cannot say this in a message
  // that names the entry.
  if (entry.id.startsWith(ROLE_SIGN)) {
    throw new InstanceConfigError(
      `models[${entry.id}].id: must not start with "@" (that sign names a model role)`,
    );
  }

  if (seenIds.has(entry.id)) {
    throw new InstanceConfigError(`models: duplicate model id "${entry.id}"`);
  }

  seenIds.add(entry.id);

  const provider = providersById.get(entry.provider);

  if (!provider) {
    throw new InstanceConfigError(
      `models[${entry.id}].provider: unknown provider id "${entry.provider}" (not defined in providers[])`,
    );
  }

  return provider;
}

function resolveModelEntry(
  entry: RawModelEntry,
  context: ModelResolutionContext,
): SystemModelCatalogEntry {
  const provider = assertValidModelEntry(entry, context);

  // The remaining fields ride along in the spread below: schema-validated
  // shape already guarantees they need no further resolution. Everything the
  // loader resolves or validates itself — billing, raw numerics, the input
  // declaration, the reasoning block, the operator's provider options — plus
  // the two server-only path fields is excluded explicitly, so nothing
  // unresolved or host-path-shaped can reach the resolved entry (and therefore
  // the public catalog).
  const {
    billing: _rawBilling,
    contextWindowTokens: _rawContextWindowTokens,
    compactionThresholdTokens: _rawCompactionThresholdTokens,
    firstTokenTimeoutSeconds: _rawFirstTokenTimeoutSeconds,
    input: _rawInput,
    maxOutputTokens: _rawMaxOutputTokens,
    providerOptions: _rawProviderOptions,
    reasoning: _rawReasoning,
    systemPromptFile: _systemPromptFile,
    toolPromptFiles: _toolPromptFiles,
    ...display
  } = entry;

  return buildModelCatalogEntry(entry, display, context, provider);
}

/** Resolve the execution-critical numeric and reasoning fields of one entry. */
function resolveModelScalars(entry: RawModelEntry, env: NodeJS.ProcessEnv) {
  return {
    reasoning: resolveModelReasoning(entry.id, entry.reasoning),
    contextWindowTokens: resolveContextWindowTokens(
      entry.id,
      entry.contextWindowTokens,
      env,
    ),
    compactionThresholdTokens: resolveOptionalModelNumber(
      entry,
      'compactionThresholdTokens',
      env,
    ),
    maxOutputTokens: resolveOptionalModelNumber(entry, 'maxOutputTokens', env),
    firstTokenTimeoutSeconds: resolveOptionalModelNumber(
      entry,
      'firstTokenTimeoutSeconds',
      env,
    ),
  };
}

/**
 * The schema-validated `models[]` fields that ride straight into the resolved
 * catalog entry: everything the loader resolves itself or must keep out of the
 * entry is omitted here, so the spread below can stay flat.
 */
type ModelDisplayFields = Omit<
  RawModelEntry,
  | 'billing'
  | 'contextWindowTokens'
  | 'compactionThresholdTokens'
  | 'input'
  | 'maxOutputTokens'
  | 'firstTokenTimeoutSeconds'
  | 'providerOptions'
  | 'reasoning'
  | 'systemPromptFile'
  | 'toolPromptFiles'
>;

/** Assemble the resolved catalog entry from its validated parts. */
function buildModelCatalogEntry(
  entry: RawModelEntry,
  display: ModelDisplayFields,
  context: ModelResolutionContext,
  provider: ProviderConfig,
): SystemModelCatalogEntry {
  const { env, promptLoader } = context;

  const {
    reasoning,
    contextWindowTokens,
    compactionThresholdTokens,
    maxOutputTokens,
    firstTokenTimeoutSeconds,
  } = resolveModelScalars(entry, env);

  const prompt = promptLoader.resolve(entry);

  const providerOptions = resolveProviderOptions(entry);

  return {
    ...display,
    source: 'system' as const,
    wire: resolveModelWire(
      provider,
      { kind: 'chat', modelId: entry.providerModelId, wire: entry.wire },
      `models[${entry.id}]`,
    ),
    billing: resolveBillingMode(entry.billing, provider.billing, provider.type),
    contextWindowTokens,
    // The schema enforces the closed set, `text` membership, and uniqueness
    // (vision-media D9); absent resolves to text only. Never checked against
    // the provider.
    input: entry.input ?? ['text'],
    ...prompt,
    ...(compactionThresholdTokens !== undefined && {
      compactionThresholdTokens,
    }),
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    ...(firstTokenTimeoutSeconds !== undefined && {
      firstTokenTimeoutSeconds,
    }),
    ...(providerOptions !== undefined && { providerOptions }),
    ...(reasoning !== undefined && { reasoning }),
    ...resolveToolPromptFilesEntry(entry.toolPromptFiles),
  };
}

/**
 * The per-tool description overrides for one model, or nothing when the entry
 * declares none — so the field stays absent rather than present-and-undefined.
 */
function resolveToolPromptFilesEntry(
  toolPromptFiles: RawModelEntry['toolPromptFiles'],
): Pick<SystemModelCatalogEntry, 'toolPromptFiles'> | Record<string, never> {
  return toolPromptFiles === undefined ? {} : { toolPromptFiles };
}

/**
 * Resolve `models[]`: the schema guarantees required-field presence and
 * element shape; this resolver owns duplicate-id rejection and the
 * `provider` cross-reference (models[].provider must name a defined
 * providers[].id — not expressible in JSON Schema, which can't reference
 * across sibling arrays).
 */
export function resolveModels(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  providersById: ReadonlyMap<string, ProviderConfig>,
  promptLoader: ReturnType<typeof createModelPromptLoader>,
): Array<SystemModelCatalogEntry> {
  const entries = raw?.models ?? [];

  const context: ModelResolutionContext = {
    env,
    providersById,
    promptLoader,
    seenIds: new Set<string>(),
  };

  return entries.map((entry) => resolveModelEntry(entry, context));
}

/** Check ONE candidate's resolved effort against the referenced model's
 *  declared levels: a byte-exact membership test, since effort values are
 *  PROVIDER-native tokens (add-reasoning-effort). The message names the
 *  candidate path and the catalogue id it matched, never the declared levels. */
export function requireCandidateEffort(
  candidatePath: string,
  effort: string,
  model: SystemModelCatalogEntry,
): string {
  if (!model.reasoning?.effortLevels.some((level) => level.value === effort)) {
    throw new InstanceConfigError(
      model.reasoning === undefined
        ? `${candidatePath}.effort: model "${model.id}" declares no reasoning`
        : `${candidatePath}.effort: not a declared effort level of model "${model.id}"`,
    );
  }

  return effort;
}

/** Validate and normalize ONE `effortLevels[]` item — a bare string or a
 *  `{ value, label }` object — mutating `seen` in place to detect a
 *  duplicate `value` across the whole list. Values are passed through
 *  untouched (see `resolveModelReasoning`'s own doc comment); `minLength: 1`
 *  only rejects the empty string, so `trim()` here is the TEST, never a
 *  transformation — a padded-but-nonblank token stays byte-for-byte. */
function resolveEffortLevel(
  modelId: string,
  index: number,
  item: string | { readonly value: string; readonly label: string },
  seen: Set<string>,
): EffortLevel {
  const value = isString(item) ? item : item.value;
  const label = isString(item) ? undefined : item.label;

  if (value.trim() === '') {
    throw new InstanceConfigError(
      `models[${modelId}].reasoning.effortLevels[${index}]: must not be blank`,
    );
  }

  if (label !== undefined && label.trim() === '') {
    throw new InstanceConfigError(
      `models[${modelId}].reasoning.effortLevels[${index}].label: must not be blank`,
    );
  }

  if (seen.has(value)) {
    throw new InstanceConfigError(
      `models[${modelId}].reasoning.effortLevels[${index}]: duplicate value "${value}"`,
    );
  }

  seen.add(value);

  return isString(item)
    ? { value: item }
    : { value: item.value, label: item.label };
}

/**
 * Resolve one entry's `reasoning` block. The schema admits bare strings and
 * `{ value, label }` objects; this normalizes to `{ value, label? }[]` and
 * owns uniqueness / blank / `defaultEffort` membership on `value` — rules
 * JSON Schema cannot express across the mixed item form.
 *
 * Values are passed through untouched — no trimming, casing, sorting, or
 * rewriting. They are opaque provider tokens, and normalizing one here would
 * silently send the provider a value the operator did not configure.
 */
function resolveModelReasoning(
  modelId: string,
  raw: RawModelEntry['reasoning'],
): ModelReasoning | undefined {
  if (raw === undefined) {
    return undefined;
  }

  const seen = new Set<string>();

  const effortLevels = raw.effortLevels.map((item, index) =>
    resolveEffortLevel(modelId, index, item, seen),
  );

  if (!seen.has(raw.defaultEffort)) {
    throw new InstanceConfigError(
      `models[${modelId}].reasoning.defaultEffort: "${raw.defaultEffort}" is not one of effortLevels [${[...seen].join(', ')}]`,
    );
  }

  return {
    effortLevels,
    defaultEffort: raw.defaultEffort,
    cacheInvalidatedByEffortChange: raw.cacheInvalidatedByEffortChange ?? false,
  };
}
