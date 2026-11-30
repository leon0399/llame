import type { CredentialResolver } from '../credential-store/credential-resolver';
import type {
  AnthropicMessagesProviderConfig,
  OpenAICodexProviderConfig,
  OpenCodeGoProviderConfig,
  OpenAICompletionsProviderConfig,
  OpenAIResponsesProviderConfig,
  ProviderConfig,
} from '../instance-config/llame-config';
import { type SystemModelCatalogEntry, toTokenPrice } from './model-catalog';
import type { ModelClient } from './model-client';
import {
  ANTHROPIC_DEFAULT_BASE_URL,
  createAnthropicModelClient,
} from './anthropic-model-client';
import { withRedactedFailures } from './model-client-failures';
import { createOpenAICompletionsModelClient } from './openai-completions-model-client';
import { createOpenAICodexModelClient } from './openai-codex-model-client';
import { createOpenAIModelClient } from './openai-model-client';
import { createOpenCodeGoModelClient } from './opencode-go-model-client';
import {
  providerBaseUrl,
  resolveModelWire,
} from '../instance-config/provider-routing';

type ModelClientDependencies = {
  createOpenAIModelClient: typeof createOpenAIModelClient;
  createOpenAICompletionsModelClient?: typeof createOpenAICompletionsModelClient;
  createOpenAICodexModelClient?: typeof createOpenAICodexModelClient;
  createAnthropicModelClient?: typeof createAnthropicModelClient;
  createOpenCodeGoModelClient?: typeof createOpenCodeGoModelClient;
};

type ModelClientContext = {
  userAgent: string;
  dependencies: ModelClientDependencies;
  resolver: CredentialResolver | null;
};

/**
 * Type-dispatch client factory (providers-and-models-as-code, #167): the
 * seam that makes adding a provider `type` a localized addition — one new
 * case here, one new client module — rather than a rework of
 * `ModelsService`. The wire is a property of the client the `type` selects,
 * never inferred from an `id`, a `baseUrl`, or a host
 * (design D1). The config schema's `type` enum gates anything else at boot,
 * so the `default` branch below is defense-in-depth, not a
 * runtime-reachable path while the schema stays in sync with this switch.
 */
export function createModelClient(
  input: {
    provider: ProviderConfig;
    model: SystemModelCatalogEntry;
    userAgent: string;
    credentials: ReadonlyArray<string>;
    resolver?: CredentialResolver | null;
  },
  /**
   * Test seam (anti-slop/no-module-mocking): overrides the per-provider
   * client constructor instead of module-mocking the client modules.
   * Production call sites never pass this — the default is the real
   * constructor.
   */
  dependencies: ModelClientDependencies = {
    createOpenAIModelClient,
    createOpenAICompletionsModelClient,
    createOpenAICodexModelClient,
    createOpenCodeGoModelClient,
  },
): ModelClient {
  return withRedactedFailures(
    buildClient(input.provider, input.model, {
      userAgent: input.userAgent,
      dependencies,
      resolver: input.resolver ?? null,
    }),
    input.credentials,
  );
}

function buildClient(
  provider: ProviderConfig,
  model: SystemModelCatalogEntry,
  context: ModelClientContext,
): ModelClient {
  const wire = resolveModelWire(
    provider,
    { kind: 'chat', modelId: model.providerModelId, wire: model.wire },
    `models[${model.id}]`,
  );

  if (provider.type === 'openai-codex') {
    return createCodexClient(provider, model, context);
  }

  if (provider.type === 'opencode-go') {
    return createOpenCodeGoClient(provider, { ...model, wire }, context);
  }

  return createWireClient(provider, { ...model, wire }, context);
}

function createWireClient(
  provider: Exclude<ProviderConfig, { type: 'openai-codex' | 'opencode-go' }>,
  model: SystemModelCatalogEntry,
  context: ModelClientContext,
): ModelClient {
  const wire = model.wire;
  const baseUrl = providerBaseUrl(provider);

  switch (wire) {
    case 'openai-responses':
      return createResponsesClient(
        { ...provider, type: wire, baseUrl, providerType: provider.type },
        model,
        context,
      );
    case 'openai-completions':
      return createCompletionsClient(
        { ...provider, type: wire, baseUrl, providerType: provider.type },
        model,
        context,
      );
    case 'anthropic-messages':
      return createMessagesClient(
        { ...provider, type: wire, baseUrl, providerType: provider.type },
        model,
        context,
      );
    default:
      throw new Error(`Unsupported chat wire: ${wire}`);
  }
}

function createResponsesClient(
  provider: OpenAIResponsesProviderConfig & { providerType: string },
  model: SystemModelCatalogEntry,
  context: ModelClientContext,
): ModelClient {
  const config: Parameters<typeof createOpenAIModelClient>[0] = {
    requestCredential:
      provider.credential !== null
        ? { kind: 'stored', name: provider.credential }
        : { kind: 'config', key: provider.key },
    resolver: context.resolver,
    providerType: provider.providerType,
    baseUrl: provider.baseUrl ?? undefined,
    providerModelId: model.providerModelId,
    modelId: model.id,
    contextWindowTokens: model.contextWindowTokens,
    userAgent: context.userAgent,
    requestHeaders: provider.headers,
    reasoningDeclared: model.reasoning !== undefined,
  };

  assignModelMetadata(config, model);

  return context.dependencies.createOpenAIModelClient(config);
}

function createCompletionsClient(
  provider: OpenAICompletionsProviderConfig & { providerType: string },
  model: SystemModelCatalogEntry,
  context: ModelClientContext,
): ModelClient {
  const config: Parameters<typeof createOpenAICompletionsModelClient>[0] = {
    requestCredential:
      provider.credential !== null
        ? { kind: 'stored', name: provider.credential }
        : { kind: 'config', key: provider.key },
    resolver: context.resolver,
    providerType: provider.providerType,
    baseUrl: provider.baseUrl,
    providerModelId: model.providerModelId,
    modelId: model.id,
    contextWindowTokens: model.contextWindowTokens,
    requestHeaders: provider.headers,
    userAgent: context.userAgent,
  };

  assignModelMetadata(config, model);

  return (
    context.dependencies.createOpenAICompletionsModelClient ??
    createOpenAICompletionsModelClient
  )(config);
}

function createMessagesClient(
  provider: AnthropicMessagesProviderConfig & { providerType: string },
  model: SystemModelCatalogEntry,
  context: ModelClientContext,
): ModelClient {
  const config: Parameters<typeof createAnthropicModelClient>[0] = {
    requestCredential:
      provider.credential !== null
        ? { kind: 'stored', name: provider.credential }
        : { kind: 'config', key: provider.key },
    resolver: context.resolver,
    providerType: provider.providerType,
    baseUrl: provider.baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL,
    providerModelId: model.providerModelId,
    modelId: model.id,
    contextWindowTokens: model.contextWindowTokens,
    userAgent: context.userAgent,
    requestHeaders: provider.headers,
    reasoningDeclared: model.reasoning !== undefined,
  };

  assignModelMetadata(config, model);

  return (
    context.dependencies.createAnthropicModelClient ??
    createAnthropicModelClient
  )(config);
}

function createCodexClient(
  provider: OpenAICodexProviderConfig,
  model: SystemModelCatalogEntry,
  context: ModelClientContext,
): ModelClient {
  const config: Parameters<typeof createOpenAICodexModelClient>[0] = {
    credential: provider.key,
    accountId: provider.accountId,
    providerModelId: model.providerModelId,
    modelId: model.id,
    contextWindowTokens: model.contextWindowTokens,
    requestHeaders: provider.headers,
    userAgent: context.userAgent,
  };

  assignModelMetadata(config, model);

  return (
    context.dependencies.createOpenAICodexModelClient ??
    createOpenAICodexModelClient
  )(config);
}

function createOpenCodeGoClient(
  provider: OpenCodeGoProviderConfig,
  model: SystemModelCatalogEntry,
  context: ModelClientContext,
): ModelClient {
  const config: Parameters<typeof createOpenCodeGoModelClient>[0] = {
    requestCredential:
      provider.credential !== null
        ? { kind: 'stored', name: provider.credential }
        : { kind: 'config', key: provider.key },
    resolver: context.resolver,
    providerModelId: model.providerModelId,
    contextWindowTokens: model.contextWindowTokens,
    modelId: model.id,
    requestHeaders: provider.headers,
    userAgent: context.userAgent,
    wire: model.wire,
    reasoningDeclared: model.reasoning !== undefined,
  };

  assignModelMetadata(config, model);

  return (
    context.dependencies.createOpenCodeGoModelClient ??
    createOpenCodeGoModelClient
  )(config);
}

function assignModelMetadata(
  config:
    | Parameters<typeof createOpenAIModelClient>[0]
    | Parameters<typeof createOpenAICompletionsModelClient>[0]
    | Parameters<typeof createAnthropicModelClient>[0]
    | Parameters<typeof createOpenAICodexModelClient>[0]
    | Parameters<typeof createOpenCodeGoModelClient>[0],
  model: SystemModelCatalogEntry,
): void {
  const pricing = toTokenPrice(model.pricingUsdPer1M);

  if (pricing !== undefined) config.pricing = pricing;

  if (model.billing !== undefined) config.billing = model.billing;

  if (model.compactionThresholdTokens !== undefined) {
    config.compactionThresholdTokens = model.compactionThresholdTokens;
  }

  // Every client's step composer decides image parts from this (vision-media D6).
  config.input = model.input;

  // The operator's provider options and per-model request limits/timeouts
  // ride the model entry, not the provider entry. Each client consumes its
  // own options; absent values stay absent.
  if (model.providerOptions !== undefined) {
    config.providerOptions = model.providerOptions;
  }

  if (model.maxOutputTokens !== undefined) {
    config.maxOutputTokens = model.maxOutputTokens;
  }

  if (model.firstTokenTimeoutSeconds !== undefined) {
    config.firstTokenTimeoutSeconds = model.firstTokenTimeoutSeconds;
  }
}
