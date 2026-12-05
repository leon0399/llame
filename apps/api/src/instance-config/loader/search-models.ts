import {
  DEFAULT_EMBEDDING_BATCH_SIZE,
  type EmbeddingModelCatalogEntry,
  type SteadConfig,
  type ProviderConfig,
  type RawInstanceConfig,
} from '../stead-config';
import { resolveModelWire } from '../provider-routing';
import {
  DEFAULT_DECISION_LIMITS,
  type DecisionModelConfig,
  type DecisionModelLimits,
  type RawDecisionModelLimits,
} from '../decision-catalog';
import { type RerankModelConfig } from '../tool-config/rerank-config';
import { InstanceConfigError } from '@workspace/config-interpolation';
import { ConfiguredCredentialCollector } from '../configured-credentials';
import { type SystemModelCatalogEntry } from '../../models/model-catalog';
import { resolveToolsConfig } from './tools';
import { resolveWebSearch } from './web-search';
import {
  readLeaf,
  requireNonBlankString,
  resolveNullableString,
  resolveOptionalPositiveInteger,
} from './primitives';
import { assertReferencesCatalog } from './model-roles';

type ResolvedSearchSettings = Pick<
  SteadConfig,
  'embeddingModels' | 'rerankModels' | 'search' | 'webSearch'
> & { tools: Omit<SteadConfig['tools'], 'allowed'> };

type InstanceSearchSettingsInput = {
  readonly env: NodeJS.ProcessEnv;
  readonly credentials: ConfiguredCredentialCollector;
  readonly providersById: ReadonlyMap<string, ProviderConfig>;
  readonly models: ReadonlyArray<SystemModelCatalogEntry>;
  readonly decisionModels: ReadonlyArray<DecisionModelConfig> | undefined;
};

export function resolveSearchSettings(
  raw: RawInstanceConfig | undefined,
  {
    env,
    credentials,
    providersById,
    models,
    decisionModels,
  }: InstanceSearchSettingsInput,
): ResolvedSearchSettings {
  const rerankModels = resolveRerankModels(
    raw,
    env,
    providersById,
    decisionModels,
  );

  // A tool's `rerank.model` names an id of either rank catalogue.
  const decisionModelIds = new Set(
    [...(decisionModels ?? []), ...(rerankModels ?? [])].map(
      (entry) => entry.id,
    ),
  );

  const tools = resolveToolsConfig(raw, { env, credentials }, decisionModelIds);
  const embeddingModels = resolveEmbeddingModels(raw, env, providersById);
  const embeddingModelIds = new Set(embeddingModels.map((m) => m.id));
  const search = resolveSearchConfig(raw, env, embeddingModelIds);

  const webSearch = resolveWebSearch(
    raw,
    { env, credentials },
    models,
    decisionModelIds,
  );

  return { embeddingModels, rerankModels, search, webSearch, tools };
}

/**
 * Resolve the optional `decisionModels[]` catalogue. It is a CATALOGUE only —
 * each entry names a decision model, and a tool's own rerank block references
 * one by id. `id`, `provider`, and `model` interpolate like other fields. The
 * cross-array references the JSON Schema cannot express are checked here: ids
 * are unique, and every provider must exist and resolve a decision wire.
 * Diagnostics use array-index paths and never print a resolved value. Absent
 * means no decision model exists.
 */
export function resolveDecisionModels(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  providersById: ReadonlyMap<string, ProviderConfig>,
): ReadonlyArray<DecisionModelConfig> | undefined {
  const entries = raw?.decisionModels;

  if (entries === undefined) return undefined;

  const indexById = new Map<string, number>();

  return entries.map((entry, index) => {
    const base = `decisionModels[${index}]`;
    const id = requireNonBlankString(`${base}.id`, entry.id, env);
    const firstIndex = indexById.get(id);

    if (firstIndex !== undefined) {
      throw new InstanceConfigError(
        `decisionModels[${firstIndex}].id and ${base}.id: duplicate decision model id`,
      );
    }

    indexById.set(id, index);

    return {
      ...resolveRankModel(
        entry,
        { id, base },
        { kind: 'decision', env, providersById },
      ),
      limits: resolveDecisionLimits(entry.limits, `${base}.limits`, env),
    };
  });
}

/**
 * Apply the decision-model limit defaults. A per-question limit declared
 * above the per-request default raises that default, so a declared window is
 * never capped by a value the operator did not write; both declared with the
 * per-question limit above the per-request one is a contradiction.
 */
function resolveDecisionLimits(
  raw: RawDecisionModelLimits | undefined,
  base: string,
  env: NodeJS.ProcessEnv,
): DecisionModelLimits {
  const field = (name: keyof RawDecisionModelLimits) =>
    resolveOptionalPositiveInteger(`${base}.${name}`, raw?.[name], env);

  const perQuestion = field('perQuestionContextTokens');
  const perRequest = field('perRequestContextTokens');

  if (
    perQuestion !== undefined &&
    perRequest !== undefined &&
    perQuestion > perRequest
  ) {
    throw new InstanceConfigError(
      `${base}: perQuestionContextTokens must not exceed perRequestContextTokens`,
    );
  }

  const perQuestionContextTokens =
    perQuestion ?? DEFAULT_DECISION_LIMITS.perQuestionContextTokens;

  return {
    perQuestionContextTokens,
    perRequestContextTokens:
      perRequest ??
      Math.max(
        DEFAULT_DECISION_LIMITS.perRequestContextTokens,
        perQuestionContextTokens,
      ),
    maxQuestionsPerRequest: field('maxQuestionsPerRequest') ?? null,
    maxConcurrentRequests:
      field('maxConcurrentRequests') ??
      DEFAULT_DECISION_LIMITS.maxConcurrentRequests,
  };
}

/** One catalogue entry: its provider exists, resolves a wire of the catalogue's kind, and its model is nonblank. */
function resolveRankModel(
  entry: RerankModelConfig,
  position: { readonly id: string; readonly base: string },
  catalogue: {
    readonly kind: 'decision' | 'rerank';
    readonly env: NodeJS.ProcessEnv;
    readonly providersById: ReadonlyMap<string, ProviderConfig>;
  },
): RerankModelConfig {
  const { id, base } = position;
  const { kind, env, providersById } = catalogue;

  const providerId = requireNonBlankString(
    `${base}.provider`,
    entry.provider,
    env,
  );

  const provider = providersById.get(providerId);

  if (provider === undefined) {
    throw new InstanceConfigError(
      `${base}.provider: does not reference any configured providers[].id`,
    );
  }

  const providerModelId = requireNonBlankString(
    `${base}.providerModelId`,
    entry.providerModelId,
    env,
  );

  const wire = resolveModelWire(
    provider,
    {
      kind,
      modelId: providerModelId,
      wire: entry.wire,
    },
    base,
  );

  return { id, provider: providerId, providerModelId, wire };
}

/**
 * Resolve the optional `rerankModels[]` catalogue, the conventional-reranker
 * sibling of `decisionModels[]`. Ids are unique across BOTH catalogues because
 * a tool's `rerank.model` names one id and the seat resolves it. Every
 * provider must exist and resolve a rerank wire. Diagnostics use array-index
 * paths and never print a resolved value.
 */
function resolveRerankModels(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  providersById: ReadonlyMap<string, ProviderConfig>,
  decisionModels: ReadonlyArray<DecisionModelConfig> | undefined,
): ReadonlyArray<RerankModelConfig> | undefined {
  const entries = raw?.rerankModels;

  if (entries === undefined) return undefined;

  const pathById = new Map(
    (decisionModels ?? []).map((entry, index) => [
      entry.id,
      `decisionModels[${index}].id`,
    ]),
  );

  return entries.map((entry, index) => {
    const base = `rerankModels[${index}]`;
    const id = requireNonBlankString(`${base}.id`, entry.id, env);
    const firstPath = pathById.get(id);

    if (firstPath !== undefined) {
      throw new InstanceConfigError(
        `${firstPath} and ${base}.id: duplicate rank model id`,
      );
    }

    pathById.set(id, `${base}.id`);

    return resolveRankModel(
      entry,
      { id, base },
      { kind: 'rerank', env, providersById },
    );
  });
}

/**
 * Resolve `embeddingModels[]` (chat-search-embeddings, design D1): the
 * schema guarantees required-field presence and element shape; this resolver
 * owns duplicate-id rejection and the `provider` cross-reference — the same
 * split `resolveModels` uses, and for the same reason (not expressible in
 * JSON Schema, which can't reference across sibling arrays). Every error
 * names the entry by id and field, never by resolved value.
 */
function resolveEmbeddingModels(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  providersById: ReadonlyMap<string, ProviderConfig>,
): Array<EmbeddingModelCatalogEntry> {
  const entries = raw?.embeddingModels ?? [];
  const seenIds = new Set<string>();

  return entries.map((entry) => {
    if (seenIds.has(entry.id)) {
      throw new InstanceConfigError(
        `embeddingModels: duplicate embedding model id "${entry.id}"`,
      );
    }

    seenIds.add(entry.id);

    const provider = providersById.get(entry.provider);

    if (!provider) {
      throw new InstanceConfigError(
        `embeddingModels[${entry.id}].provider: unknown provider id "${entry.provider}" (not defined in providers[])`,
      );
    }

    const wire = resolveModelWire(
      provider,
      { kind: 'embedding', modelId: entry.providerModelId, wire: entry.wire },
      `embeddingModels[${entry.id}]`,
    );

    // dimensions/id/provider/providerModelId presence+shape are schema-
    // guaranteed; revision/documentPrefix/queryPrefix need no resolution
    // (no {env:}/{path:} interpolation on this entry — same posture as
    // models[]'s display fields) so they ride along in the spread rather
    // than each needing its own presence check.
    return {
      ...entry,
      wire,
      batchSize: entry.batchSize ?? DEFAULT_EMBEDDING_BATCH_SIZE,
      distanceMetric: entry.distanceMetric ?? 'cosine',
    };
  });
}

/**
 * Resolve `search`: per-corpus intended-embedding-model selection (design
 * D6). `chats` is the only corpus this change embeds. Absent -> no intended
 * model, no embedding work (off-by-default).
 */
function resolveSearchConfig(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  embeddingModelIds: ReadonlySet<string>,
): SteadConfig['search'] {
  const chatsEmbeddingModelId = resolveNullableString({
    configPath: 'search.chats.embeddingModelId',
    ...readLeaf(raw?.search, 'chats', 'embeddingModelId'),
    env,
  });

  assertReferencesCatalog(
    'search.chats.embeddingModelId',
    chatsEmbeddingModelId,
    embeddingModelIds,
    'embeddingModels[].id',
  );

  return {
    chats: { embeddingModelId: chatsEmbeddingModelId },
  };
}
