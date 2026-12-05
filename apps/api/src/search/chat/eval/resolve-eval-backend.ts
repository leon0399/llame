import type { SteadConfig } from '../../../instance-config/stead-config';
import type { CredentialResolver } from '../../../credential-store/credential-resolver';

import { loadInstanceConfig } from '../../../instance-config/config-loader';
import { createOpenAIEmbeddingBackend } from '../../embedding/openai-embedding-backend';
import { resolveEmbeddingBackendConfig } from '../../embedding/search-embed.worker';
import type { EmbeddingBackend } from '../../../retrieval/embedding-backend';

export type EvalEmbedBackend = {
  backend: EmbeddingBackend;
  modelKey: string;
  dimensions: number;
};

/** Evaluation uses the same account, wire, credential and header resolution as the worker. */
export function resolveEvalEmbedBackend(
  resolver: CredentialResolver | null = null,
): EvalEmbedBackend | undefined {
  let config: SteadConfig;

  try {
    config = loadInstanceConfig();
  } catch {
    return undefined;
  }

  const model = config.embeddingModels.find(
    (entry) => entry.id === config.search.chats.embeddingModelId,
  );

  if (model === undefined) return undefined;

  return {
    backend: createOpenAIEmbeddingBackend(
      resolveEmbeddingBackendConfig(model, config.providers),
      { resolver },
    ),
    modelKey: model.id,
    dimensions: model.dimensions,
  };
}
