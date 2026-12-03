import { type RawInstanceConfig } from '../stead-config';
import type {
  RawWebSearchConfig,
  RawWebSearchEngineEntry,
  WebSearchConfig,
  WebSearchEngineConfig,
} from '../web-search-config';
import { WEB_SEARCH_FETCH_LIMIT_DEFAULT } from '../web-search-config';
import { InstanceConfigError } from '@workspace/config-interpolation';
import { type SystemModelCatalogEntry } from '../../models/model-catalog';
import {
  INTERPOLATION_TOKEN_SYNTAX,
  type LoaderContext,
  requireNonBlankString,
  requireResolvedNumber,
  resolveNullableString,
  resolveNumeric,
} from './primitives';
import { resolveToolRerank } from './tools';

/** Resolve the configured web-search engines and the tool's own rerank block. */
export function resolveWebSearch(
  raw: RawInstanceConfig | undefined,
  { env, credentials }: LoaderContext,
  allowed: ReadonlyArray<string>,
  models: ReadonlyArray<SystemModelCatalogEntry>,
  decisionModelIds: ReadonlySet<string>,
): WebSearchConfig | undefined {
  const section = raw?.webSearch;

  if (section === undefined) {
    if (allowed.includes('web_search')) {
      throw new InstanceConfigError(
        'webSearch.chain: required when tools.allowed contains web_search',
      );
    }

    return undefined;
  }

  const modelsById = new Map(models.map((model) => [model.id, model]));

  const engines = resolveWebSearchEngines(
    section.engines,
    { env, credentials },
    modelsById,
  );

  assertWebSearchChain(section.chain, engines);

  const rerank = resolveToolRerank(
    section.rerank,
    'webSearch.rerank',
    env,
    decisionModelIds,
  );

  return {
    engines,
    chain: section.chain,
    fetchLimit: section.fetchLimit ?? WEB_SEARCH_FETCH_LIMIT_DEFAULT,
    ...(rerank !== undefined && { rerank }),
  };
}

function resolveWebSearchTimeout(
  entry: Exclude<RawWebSearchEngineEntry, { type: 'aggregate' }>,
  entryPath: string,
  env: NodeJS.ProcessEnv,
): number {
  const timeoutPath = `${entryPath}.timeoutSeconds`;

  return requireResolvedNumber(
    resolveNumeric({
      configPath: timeoutPath,
      present: entry.timeoutSeconds !== undefined,
      raw: entry.timeoutSeconds,
      builtInDefault: 60,
      nullable: false,
      env,
    }),
    timeoutPath,
  );
}

/**
 * Every code point Unicode treats as a mandatory line break: LF, VT, FF, CR,
 * NEL, LS, PS. The catalog places an engine id and its description on a line of
 * their own, so a value that carries one would start a line of its own inside
 * it. A code-point set rather than a character class: `\s` would also match
 * ordinary spaces, and a literal control-character class trips the lint rule
 * against control characters in regular expressions.
 */
const LINE_BREAK_CODE_POINTS: ReadonlySet<number> = new Set([
  0x0a, 0x0b, 0x0c, 0x0d, 0x85, 0x20_28, 0x20_29,
]);

function hasLineBreak(value: string): boolean {
  for (const character of value) {
    if (LINE_BREAK_CODE_POINTS.has(character.codePointAt(0)!)) return true;
  }

  return false;
}

/**
 * Resolve one engine's optional model-facing `description`. The value reaches
 * the model, so it is literal text: an interpolation token could carry a
 * credential into the declared description, and a line break would break the
 * catalog entry it belongs to.
 */
function resolveWebSearchDescription(
  entry: RawWebSearchEngineEntry,
  entryPath: string,
): string | undefined {
  const description = entry.description;

  if (description === undefined) return undefined;
  const descriptionPath = `${entryPath}.description`;

  if (INTERPOLATION_TOKEN_SYNTAX.test(description)) {
    throw new InstanceConfigError(
      `${descriptionPath}: engine descriptions are literal text and do not support interpolation`,
    );
  }

  if (hasLineBreak(description)) {
    throw new InstanceConfigError(`${descriptionPath}: must be one line`);
  }

  return description;
}

/**
 * Check one engine id. The catalog prints the id as the model-facing key of
 * its entry, so it must stay one line and spell itself exactly as the tool
 * accepts it: a tag-shaped id would be neutralized in the catalog and could
 * then never be selected.
 */
function assertWebSearchEngineId(id: string, idPath: string): void {
  if (hasLineBreak(id)) {
    throw new InstanceConfigError(`${idPath}: must be one line`);
  }

  if (/[<>]/u.test(id)) {
    throw new InstanceConfigError(`${idPath}: must not contain angle brackets`);
  }
}

function resolveWebSearchEngines(
  entries: RawWebSearchConfig['engines'],
  { env, credentials }: LoaderContext,
  modelsById: ReadonlyMap<string, SystemModelCatalogEntry>,
): ReadonlyArray<WebSearchEngineConfig> {
  const seenEngineIds = new Set<string>();

  const engines = entries.map((entry, index) => {
    assertWebSearchEngineId(entry.id, `webSearch.engines[${index}].id`);

    if (seenEngineIds.has(entry.id)) {
      throw new InstanceConfigError(
        `webSearch.engines: duplicate engine id "${entry.id}"`,
      );
    }

    seenEngineIds.add(entry.id);

    const entryPath = `webSearch.engines[${entry.id}]`;
    const description = resolveWebSearchDescription(entry, entryPath);

    if (entry.type === 'aggregate')
      return {
        id: entry.id,
        type: entry.type,
        engines: entry.engines,
        ...(description !== undefined && { description }),
      };
    const timeoutSeconds = resolveWebSearchTimeout(entry, entryPath, env);

    return {
      ...resolveWebSearchEngine(
        entry,
        entryPath,
        timeoutSeconds,
        { env, credentials },
        modelsById,
      ),
      ...(description !== undefined && { description }),
    };
  });

  assertAggregateChildren(engines);

  return engines;
}

function assertAggregateChildren(
  engines: ReadonlyArray<WebSearchEngineConfig>,
): void {
  const enginesById = new Map(engines.map((engine) => [engine.id, engine]));

  for (const engine of engines) {
    if (engine.type !== 'aggregate') {
      continue;
    }

    const childrenPath = `webSearch.engines[${engine.id}].engines`;

    for (const childId of engine.engines) {
      const child = enginesById.get(childId);

      if (child === undefined) {
        throw new InstanceConfigError(
          `${childrenPath}: unknown engine id "${childId}"`,
        );
      }

      if (child.type === 'aggregate') {
        throw new InstanceConfigError(
          `${childrenPath}: child "${childId}" must not be an aggregate`,
        );
      }
    }
  }
}

function resolveModelHostedEngine(
  entry: Extract<RawWebSearchEngineEntry, { type: 'model-hosted' }>,
  entryPath: string,
  timeoutSeconds: number,
  modelsById: ReadonlyMap<string, SystemModelCatalogEntry>,
): WebSearchEngineConfig {
  const modelPath = `${entryPath}.model`;
  const model = modelsById.get(entry.model);

  if (model === undefined) {
    throw new InstanceConfigError(
      `${modelPath}: unknown model id "${entry.model}"`,
    );
  }

  const wire = model.wire;

  if (
    wire !== 'openai-responses' &&
    wire !== 'openai-codex' &&
    wire !== 'anthropic-messages'
  ) {
    throw new InstanceConfigError(
      `${modelPath}: unsupported model wire "${wire ?? 'unknown'}"`,
    );
  }

  return {
    id: entry.id,
    type: entry.type,
    model: entry.model,
    wire,
    timeoutSeconds,
  };
}

function resolveWebSearchEngine(
  entry: Exclude<RawWebSearchEngineEntry, { type: 'aggregate' }>,
  entryPath: string,
  timeoutSeconds: number,
  { env, credentials }: LoaderContext,
  modelsById: ReadonlyMap<string, SystemModelCatalogEntry>,
): WebSearchEngineConfig {
  const base = { id: entry.id, timeoutSeconds };

  if (entry.type === 'model-hosted') {
    return resolveModelHostedEngine(
      entry,
      entryPath,
      timeoutSeconds,
      modelsById,
    );
  }

  return resolveWebSearchResultEngine(entry, entryPath, base, {
    env,
    credentials,
  });
}

function resolveWebSearchResultEngine(
  entry: Exclude<
    RawWebSearchEngineEntry,
    { type: 'aggregate' | 'model-hosted' }
  >,
  entryPath: string,
  base: { id: string; timeoutSeconds: number },
  { env, credentials }: LoaderContext,
): WebSearchEngineConfig {
  if (entry.type === 'searxng') {
    return {
      ...base,
      type: entry.type,
      baseUrl: resolveSearxngBaseUrl(
        `${entryPath}.baseUrl`,
        entry.baseUrl,
        env,
      ),
    };
  }

  if (entry.type === 'exa-mcp') {
    const key =
      resolveNullableString({
        configPath: `${entryPath}.key`,
        present: entry.key !== undefined,
        raw: entry.key,
        env,
        onResolved: credentials.onSecret,
      }) ?? undefined;

    return { ...base, type: entry.type, key };
  }

  if (entry.type === 'duckduckgo' || entry.type === 'parallel-mcp') {
    return { ...base, type: entry.type };
  }

  if (entry.type === 'yandex') {
    return resolveYandexEngine(entry, entryPath, base, { env, credentials });
  }

  return resolveKeyedEngine(entry, entryPath, base, { env, credentials });
}

function resolveYandexEngine(
  entry: Extract<RawWebSearchEngineEntry, { type: 'yandex' }>,
  entryPath: string,
  base: { id: string; timeoutSeconds: number },
  { env, credentials }: LoaderContext,
): WebSearchEngineConfig {
  const key = requireNonBlankString(
    `${entryPath}.key`,
    entry.key,
    env,
    credentials.onSecret,
  );

  const folderId =
    resolveNullableString({
      configPath: `${entryPath}.folderId`,
      present: entry.folderId !== undefined,
      raw: entry.folderId,
      env,
    }) ?? undefined;

  return {
    ...base,
    type: entry.type,
    key,
    searchType: entry.searchType,
    folderId,
  };
}

function resolveKeyedEngine(
  entry: Extract<
    RawWebSearchEngineEntry,
    { type: 'brave' | 'deepseek' | 'exa' | 'perplexity' | 'parallel' }
  >,
  entryPath: string,
  base: { id: string; timeoutSeconds: number },
  { env, credentials }: LoaderContext,
): WebSearchEngineConfig {
  const key = requireNonBlankString(
    `${entryPath}.key`,
    entry.key,
    env,
    credentials.onSecret,
  );

  if (entry.type !== 'parallel') return { ...base, type: entry.type, key };

  return { ...base, type: entry.type, key, mode: entry.mode ?? 'fast' };
}

function resolveSearxngBaseUrl(
  configPath: string,
  raw: string,
  env: NodeJS.ProcessEnv,
): string {
  const resolved = requireNonBlankString(configPath, raw, env);
  const parsedUrl = URL.parse(resolved);

  if (
    parsedUrl === null ||
    (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
    parsedUrl.username !== '' ||
    parsedUrl.password !== '' ||
    parsedUrl.search !== '' ||
    parsedUrl.hash !== ''
  ) {
    throw new InstanceConfigError(
      `${configPath}: must be an absolute http or https URL without userinfo, query, or fragment`,
    );
  }

  return resolved;
}

function assertWebSearchChain(
  chain: ReadonlyArray<string>,
  engines: ReadonlyArray<WebSearchEngineConfig>,
): void {
  const engineIds = new Set(engines.map((entry) => entry.id));

  for (const id of chain) {
    if (!engineIds.has(id)) {
      throw new InstanceConfigError(
        `webSearch.chain: unknown engine id "${id}"`,
      );
    }
  }
}
