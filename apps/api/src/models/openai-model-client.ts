import { createOpenAI, type OpenAIProvider } from '@ai-sdk/openai';
import type { LanguageModelV3 } from '@ai-sdk/provider';
import { streamText } from 'ai';
import { classifyResponses } from './provider-failure/classify-responses';
import {
  classifiedFailure,
  type ProviderFailureMiddlewareOptions,
} from './provider-failure/provider-failure-middleware';
import {
  applyRequestRecovery,
  withRequestRecovery,
} from './request-recovery/request-recovery';

import {
  agentTelemetry,
  type BillingMode,
  createModelStreamFinishCallback,
  type ModelClient,
  type ModelFailureSanitizer,
  type ModelObjectInput,
  type ModelStreamInput,
  type ModelStreamResult,
} from './model-client';
import { generateToolBoundObject } from './object-generation/model-object-generation';
import {
  mergeRequestHeaders,
  renderRequestHeaders,
  renderSessionId,
  type RequestHeaderTemplates,
  type RequestHeaders,
  type RenderedRequestHeaders,
} from './request-headers';
import {
  bearerAuthorization,
  createCredentialFetch,
  deferredAuthenticationHeaders,
  type CredentialFetch,
  type CredentialResolverPort,
  type RequestCredential,
} from '../credential-store/credential-request';
import { applyRequestUsageCallback } from './streaming/request-usage';
import type { ModelInput, TokenPrice } from './model-catalog';
import { installStepPreparation } from './step-composer';
import {
  composeProviderOptions,
  type ProviderOptionRecord,
} from './provider-options';

import {
  applyToolCallingOptions,
  runStreamChannel,
} from './streaming/stream-channel';
import {
  createToolCallGate,
  type ToolCallGate,
} from './streaming/tool-call-gate';

/**
 * Non-empty placeholder credential for a keyless provider (#162): a genuinely
 * keyless OpenAI-compatible endpoint (e.g. local Ollama with no auth) never
 * inspects this value, but `@ai-sdk/provider-utils`'s `loadApiKey` throws
 * `LoadAPIKeyError` when `apiKey` is omitted entirely and no `OPENAI_API_KEY`
 * is set in the process environment — omitting `apiKey` is therefore NOT the
 * same as "no credential required". A hosted endpoint that actually needs
 * auth still fails, just at request time (401) instead of at construction,
 * which matches the existing "provider credential validity is not
 * prevalidated" contract.
 */
export const KEYLESS_PLACEHOLDER_API_KEY = 'keyless-no-credential-configured';

/**
 * The per-call `headers` every language-model request carries: Stead's product
 * token as the lowercase `user-agent` (design D6). Every wire's client sends
 * these on each `streamText`/`generateText`/`generateObject` call rather than
 * on its provider-level headers, because the AI SDK replaces a provider-level
 * `User-Agent` with its own `ai/<version>` on structured requests; the key is
 * lowercase so it replaces the adapter's own header instead of duplicating it.
 * Single-sourced here so no client can drift on the key or the value.
 */
export function productUserAgentHeaders(config: {
  userAgent: string;
}): RequestHeaders {
  return { 'user-agent': config.userAgent };
}

/** Builds the provider-failure classifier and bounded sanitizer for one call. */
function providerFailureOptions(
  config: OpenAIModelClientConfig,
  abortSignal?: AbortSignal,
): ProviderFailureMiddlewareOptions {
  return {
    provider: config.providerType ?? config.provider ?? 'openai',
    classify: classifyResponses,
    sanitize: config.sanitizeError,
    abortSignal,
  };
}

function streamSanitizer(
  config: OpenAIModelClientConfig,
  abortSignal?: AbortSignal,
): ModelFailureSanitizer {
  const options = providerFailureOptions(config, abortSignal);

  return (error) => classifiedFailure(error, options);
}

export type OpenAIModelClientConfig = {
  requestCredential: RequestCredential;
  resolver: CredentialResolverPort | null;
  providerModelId: string;
  modelId: string;
  contextWindowTokens: number;
  /**
   * Stead's product token and version (`stead/<version>`), read once at boot
   * under the instance-configuration contract (design D6) and sent as the
   * lowercase `user-agent` on the PER-CALL headers of every language-model
   * request this client issues — streaming and structured generation alike.
   * Per-call rather than provider-level: the AI SDK replaces a
   * provider-level `User-Agent` with its own token on structured requests.
   */
  userAgent: string;
  /** Startup-resolved operator header templates rendered for every request. */
  requestHeaders: RequestHeaderTemplates;
  baseUrl?: string;
  /** Fixed-provider transport headers. */
  headers?: Record<string, string>;
  /** Fixed-provider transport fetch wrapper. */
  fetch?: typeof globalThis.fetch;
  /** Omit structured-object generation when the transport does not support it. */
  generateObject?: boolean;
  /**
   * Operator request options (`models[].providerOptions`), the free-form
   * inner record as written in config — this client wraps it under the
   * Responses wire's `openai` namespace and strips the wire's reserved paths
   * (design D5) on every request it issues, streaming and structured
   * generation alike. Streaming composes it under the fixed precedence:
   * client defaults < operator < run effort < client invariants, with `null`
   * at any depth removing a defaulted key; a structured request carries the
   * operator layer and the wire's invariants (no default, no effort).
   */
  providerOptions?: ProviderOptionRecord;
  /**
   * Client-owned options no operator value — `null` included — can remove or
   * replace (design D5). The codex subscription transport pins
   * `reasoningSummary: 'auto'` here; `store: false` is the Responses wire's
   * own invariant, applied after this record to every request of either
   * client (design D12). A configured record can add to those invariants but
   * never remove them.
   */
  providerOptionInvariants?: ProviderOptionRecord;
  /**
   * Catalog `models[].maxOutputTokens` (design D17), forwarded as the AI
   * SDK's `maxOutputTokens` setting on every request this client issues —
   * streaming (compaction included) and structured generation alike. It is a
   * call setting, not a namespaced provider option, so an operator cannot
   * reach it through `providerOptions`. Absent leaves the adapter's own
   * default in force.
   */
  maxOutputTokens?: number;
  /** Public provider identifier exposed by this client. */
  provider?: string;
  /** Original provider type, preserved when a wire adapter is selected. */
  providerType?: string;
  /** Replaces provider errors before they enter the run lifecycle. */
  sanitizeError?: (error: unknown) => Error;
  pricing?: TokenPrice;
  billing?: BillingMode;
  compactionThresholdTokens?: number;
  firstTokenTimeoutSeconds?: number;
  /** Catalog `models[].input`; absent means `['text']`. */
  input?: ReadonlyArray<ModelInput>;
  /**
   * The entry's `models[].reasoning` declaration — presence of the vocabulary
   * is the declaration, as on the Messages client. A declared entry forces the
   * adapter's reasoning treatment (`forceReasoning: true`), so an id the
   * adapter does not recognize still asks for `reasoning.encrypted_content`
   * (design D12). Absent or false leaves the adapter's own id rule in force.
   */
  reasoningDeclared?: boolean;
};

/**
 * Test seam (anti-slop/no-module-mocking): overrides the AI SDK's
 * provider-factory and streaming entry points instead of module-mocking
 * `@ai-sdk/openai`/`ai`. Production call sites never pass this — the default
 * is the real SDK.
 */
export type OpenAIModelClientDependencies = {
  createOpenAI: typeof createOpenAI;
  streamText: (options: Parameters<typeof streamText>[0]) => ModelStreamResult;
};

/** Operator paths that can override prompts, tool choice, or cross-Chat state. */
const RESPONSES_RESERVED_PROVIDER_OPTION_PATHS: ReadonlyArray<string> = [
  'conversation',
  'previousResponseId',
  'instructions',
  'systemMessageMode',
  'allowedTools',
];

/**
 * The per-client pieces every request reuses, so they are built once when the
 * client is created: the config never changes afterwards, and the invariants
 * are derived from it.
 */
type ResponsesClientContext = {
  config: OpenAIModelClientConfig;
  invariants: ProviderOptionRecord;
  createProvider: (fetcher: typeof globalThis.fetch) => OpenAIProvider;
};

/** Places composed settings under the namespace used by the Responses adapter. */
function responsesProviderOptions(
  composed: ProviderOptionRecord | undefined,
): Pick<Parameters<typeof streamText>[0], 'providerOptions'> {
  return { providerOptions: { openai: composed ?? {} } };
}

/** Client-owned invariants keep Responses stateless and preserve reasoning rules. */
function responsesInvariants(
  config: OpenAIModelClientConfig,
): ProviderOptionRecord {
  return {
    ...config.providerOptionInvariants,
    store: false,
    ...(config.reasoningDeclared === true && { forceReasoning: true }),
  };
}

function credentialFetch(
  config: OpenAIModelClientConfig,
  sessionId: string,
  rendered: RenderedRequestHeaders,
) {
  return createCredentialFetch({
    base: config.fetch ?? globalThis.fetch,
    resolver: config.resolver,
    credential: config.requestCredential,
    authorize: bearerAuthorization,
    deferredHeaders: deferredAuthenticationHeaders(rendered),
    sessionId,
  });
}

/**
 * Composes per-call headers and operator/default/invariant options.
 */
function applyRequestOptions(
  streamOptions: Parameters<typeof streamText>[0],
  config: OpenAIModelClientConfig,
  input: ModelStreamInput,
  request: {
    invariants: ProviderOptionRecord;
    rendered: RenderedRequestHeaders;
  },
): void {
  const { invariants, rendered } = request;
  streamOptions.headers = mergeRequestHeaders(
    productUserAgentHeaders(config),
    rendered.headers,
  );
  streamOptions.experimental_telemetry = agentTelemetry(input.chat);
  streamOptions.providerOptions = responsesProviderOptions(
    composeProviderOptions({
      defaults: { reasoningSummary: 'auto' },
      ...(config.providerOptions !== undefined && {
        operator: config.providerOptions,
      }),
      ...(input.effort !== undefined && {
        effort: { reasoningEffort: input.effort },
      }),
      invariants,
      reservedPaths: RESPONSES_RESERVED_PROVIDER_OPTION_PATHS,
    }),
  ).providerOptions;
}

/** Composes structured-generation options without run-level effort. */
function composeStructuredProviderOptions(
  context: ResponsesClientContext,
): Pick<Parameters<typeof streamText>[0], 'providerOptions'> {
  const { config, invariants } = context;

  return responsesProviderOptions(
    composeProviderOptions({
      ...(config.providerOptions !== undefined && {
        operator: config.providerOptions,
      }),
      invariants,
      reservedPaths: RESPONSES_RESERVED_PROVIDER_OPTION_PATHS,
    }),
  );
}

/** Builds the Responses stream using one fullStream consumer. */
type OpenAIStreamRequest = {
  provider: OpenAIProvider;
  requestFetch: CredentialFetch;
  input: ModelStreamInput;
  gate: ToolCallGate;
  rendered: RenderedRequestHeaders;
};

function buildOpenAIStreamOptions(
  context: ResponsesClientContext,
  request: OpenAIStreamRequest,
): Parameters<typeof streamText>[0] & { model: LanguageModelV3 } {
  const { provider, requestFetch, input, gate, rendered } = request;
  const { config, invariants } = context;

  const sanitize = streamSanitizer(config, input.abortSignal);

  const streamOptions: Parameters<typeof streamText>[0] & {
    model: LanguageModelV3;
  } = {
    model: provider(config.providerModelId),
    messages: input.messages,
    system: input.system,
    abortSignal: input.abortSignal,
    onError: ({ error }) => input.onError?.({ error: sanitize(error) }),
    onFinish: createModelStreamFinishCallback(input.onFinish),
    maxOutputTokens: config.maxOutputTokens,
    maxRetries: 0,
  };

  applyRequestOptions(streamOptions, config, input, { invariants, rendered });
  applyToolCallingOptions(streamOptions, input, gate);
  installStepPreparation(streamOptions, input, config);
  applyRequestRecovery(streamOptions, input, {
    ...providerFailureOptions(config, input.abortSignal),
    firstTokenTimeoutSeconds: config.firstTokenTimeoutSeconds,
    recoverCredential: requestFetch.recover,
  });
  applyRequestUsageCallback(streamOptions, input);

  return streamOptions;
}

function runOpenAIStream(
  context: ResponsesClientContext,
  dependencies: OpenAIModelClientDependencies,
  input: ModelStreamInput,
): ModelStreamResult {
  const gate = createToolCallGate();
  const sessionId = renderSessionId(input.chat);

  const rendered = renderRequestHeaders(
    context.config.requestHeaders,
    sessionId,
  );

  const requestFetch = credentialFetch(context.config, sessionId, rendered);
  const provider = context.createProvider(requestFetch);

  const streamOptions = buildOpenAIStreamOptions(context, {
    provider,
    requestFetch,
    input,
    rendered,
    gate,
  });

  return runStreamChannel({
    streamOptions,
    input,
    gate,
    runStreamText: dependencies.streamText,
    sanitizeError: streamSanitizer(context.config, input.abortSignal),
  });
}

/**
 * Creates the provider and the per-client request context once: the config
 * never changes afterwards and the invariants derive from it.
 */
function createResponsesClientContext(
  config: OpenAIModelClientConfig,
  dependencies: OpenAIModelClientDependencies,
): ResponsesClientContext {
  return {
    config,
    invariants: responsesInvariants(config),
    createProvider: (fetcher) =>
      dependencies.createOpenAI({
        apiKey: KEYLESS_PLACEHOLDER_API_KEY,
        ...(config.baseUrl && { baseURL: config.baseUrl }),
        ...(config.headers && { headers: config.headers }),
        fetch: fetcher,
      }),
  };
}

function createStructuredObjectGenerator(context: ResponsesClientContext) {
  const { config } = context;

  return async <OBJECT>(input: ModelObjectInput<OBJECT>) => {
    try {
      const sessionId = renderSessionId(input.chat);
      const rendered = renderRequestHeaders(config.requestHeaders, sessionId);
      const requestFetch = credentialFetch(config, sessionId, rendered);
      const provider = context.createProvider(requestFetch);

      return await generateToolBoundObject(
        withRequestRecovery(provider(config.providerModelId), {
          ...providerFailureOptions(config, input.abortSignal),
          firstTokenTimeoutSeconds: config.firstTokenTimeoutSeconds,
          bufferWholeSend: true,
          recoverCredential: requestFetch.recover,
        }),
        input,
        {
          headers: mergeRequestHeaders(
            productUserAgentHeaders(config),
            rendered.headers,
          ),
          ...composeStructuredProviderOptions(context),
          maxOutputTokens: config.maxOutputTokens,
        },
      );
    } catch (error) {
      throw classifiedFailure(
        error,
        providerFailureOptions(config, input.abortSignal),
      );
    }
  };
}

/**
 * Creates a model client that executes the Responses wire for an
 * `openai-responses` provider entry, at its configured `baseUrl` (default:
 * OpenAI's hosted API). The wire is fixed by construction, never inferred
 * from the entry's id or host; the Codex subscription client builds on this
 * one for its fixed Responses transport.
 *
 * `modelId` is the opaque Stead id used for telemetry and API events.
 * `providerModelId` is the server-only model id sent to the provider.
 * @returns A model client that streams text using the configured model
 */
export function createOpenAIModelClient(
  config: OpenAIModelClientConfig,
  dependencies: OpenAIModelClientDependencies = { createOpenAI, streamText },
): ModelClient {
  const context = createResponsesClientContext(config, dependencies);

  return {
    model: config.modelId,
    provider: config.provider ?? 'openai',
    contextWindowTokens: config.contextWindowTokens,
    ...(config.pricing !== undefined && { pricing: config.pricing }),
    ...(config.billing !== undefined && { billing: config.billing }),
    ...(config.compactionThresholdTokens !== undefined && {
      compactionThresholdTokens: config.compactionThresholdTokens,
    }),
    ...(config.input !== undefined && { input: config.input }),
    streamText: (input: ModelStreamInput) => {
      try {
        return runOpenAIStream(context, dependencies, input);
      } catch (error) {
        throw classifiedFailure(
          error,
          providerFailureOptions(config, input.abortSignal),
        );
      }
    },
    ...(config.generateObject !== false && {
      generateObject: createStructuredObjectGenerator(context),
    }),
  };
}
