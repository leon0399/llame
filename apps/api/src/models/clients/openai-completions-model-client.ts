import {
  createOpenAICompatible,
  type OpenAICompatibleProvider,
} from '@ai-sdk/openai-compatible';
import {
  APICallError,
  JSONParseError,
  TypeValidationError,
  type LanguageModelV3,
  type LanguageModelV3Message,
} from '@ai-sdk/provider';
import {
  streamText,
  type OutputInterface,
  type StreamTextOnErrorCallback,
  type StreamTextResult,
  type ToolSet,
  wrapLanguageModel,
} from 'ai';
import { isRecord, isString } from '@workspace/runtime-safety';

import {
  agentTelemetry,
  type BillingMode,
  type ChatIdentity,
  createModelStreamFinishCallback,
  type ModelClient,
  type ModelObjectInput,
  type ModelStreamInput,
} from '../model-client';
import type { ModelInput, TokenPrice } from '../model-catalog';
import { installStepPreparation } from '../step-composer';
import {
  type ProviderOptionRecord,
  composeProviderOptions,
} from '../provider-options';
import {
  KEYLESS_PLACEHOLDER_API_KEY,
  productUserAgentHeaders,
} from '../openai-model-client';
import {
  applyToolCallingOptions,
  awaitSettlementAfter,
  deferTerminalCallbacks,
  hasStreamChannel,
  trackAbortSettlement,
  type AbortSettlement,
} from '../streaming/stream-channel';
import { generateToolBoundObject } from '../object-generation/model-object-generation';
import {
  mergeRequestHeaders,
  renderRequestHeaders,
  renderSessionId,
  type RequestHeaderTemplates,
  type RenderedRequestHeaders,
} from '../request-headers';
import {
  bearerAuthorization,
  createCredentialFetch,
  deferredAuthenticationHeaders,
  type CredentialFetch,
  type CredentialResolverPort,
  type RequestCredential,
} from '../../credential-store/credential-request';
import { applyRequestUsageCallback } from '../streaming/request-usage';
import {
  applyRequestRecovery,
  withRequestRecovery,
} from '../request-recovery/request-recovery';
import { forwardChunk } from '../streaming/stream-parts';
import {
  createToolCallGate,
  type ToolCallGate,
} from '../streaming/tool-call-gate';

import { ProviderFailure } from '../provider-failure/provider-failure';
import { classifyCompletions } from '../provider-failure/classify-completions';
import {
  classifiedFailure,
  captureRequestFailure,
} from '../provider-failure/provider-failure-middleware';

/**
 * Wire identity of this adapter: `@ai-sdk/openai-compatible` is Chat
 * Completions only, so it doubles as the client's public `provider` label and
 * as its option namespace when a transport composed over this wire configures
 * no name of its own.
 */
const COMPATIBLE_PROVIDER_NAME = 'openai-completions';

/** The `streamText` options this client builds, with its model named. */
type StreamOptions = Parameters<typeof streamText>[0] & {
  model: LanguageModelV3;
};

export type OpenAICompletionsModelClientConfig = {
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
  /** Required: the compatible adapter has no default endpoint. */
  baseUrl: string;
  /**
   * Provider name override (design D2): a transport composed over this wire
   * names itself, so the name reaches the adapter factory, is reported as the
   * client's `provider`, and derives the option namespace the operator's
   * record is composed under. Absent means the wire's own name.
   */
  provider?: string;
  /** Original configured provider type used for failure classification. */
  providerType?: string;
  /**
   * Fixed transport headers, forwarded to the adapter provider exactly as the
   * Responses client forwards its own (design D2): constant for the client's
   * life, so they ride the provider settings while the per-call headers carry
   * only what changes per request.
   */
  headers?: Record<string, string>;
  /**
   * Fixed transport fetch wrapper — the Go transport's redirect rejection,
   * exactly as the Responses client accepts one for the Codex transport.
   */
  fetch?: typeof globalThis.fetch;
  /**
   * Renders one provider header from the request's Chat identity (design D3):
   * the composing module names the header and derives its value from the facts
   * the call site supplied. Merged into the per-call headers of the streaming
   * and the structured request alike; absent means the identity reaches no
   * header at all.
   */
  sessionHeader?: (
    chat: ChatIdentity,
    sessionId: string,
  ) => { name: string; value: string };
  pricing?: TokenPrice;
  billing?: BillingMode;
  compactionThresholdTokens?: number;
  firstTokenTimeoutSeconds?: number;
  /** Catalog `models[].input`; absent means `['text']`. */
  input?: ReadonlyArray<ModelInput>;
  /**
   * Operator-authored provider-native options, keyed as the adapter
   * documents them (provider-api-selection): carried by the factory from
   * the model entry and composed at request time rather than sent verbatim —
   * with the run's effort on a streaming request, alone on a
   * structured-generation one.
   */
  providerOptions?: ProviderOptionRecord;
  /** Optional catalog output limit, forwarded as the request's `maxOutputTokens` setting. */
  maxOutputTokens?: number;
  /**
   * Whether streaming requests ask the server for usage
   * (`stream_options.include_usage`). Absent means they ask; a transport whose
   * server answers the flag with a stream the adapter cannot finish sets
   * `false` and records whatever usage the server sends unasked.
   */
  includeUsage?: boolean;
};

/**
 * Test seam (anti-slop/no-module-mocking): overrides the AI SDK's
 * provider-factory and streaming entry points instead of module-mocking
 * `@ai-sdk/openai-compatible`/`ai`. Production call sites never pass this —
 * the default is the real SDK.
 */
export type OpenAICompletionsModelClientDependencies = {
  createOpenAICompatible: typeof createOpenAICompatible;
  streamText: (
    options: Parameters<typeof streamText>[0],
  ) => StreamTextResult<ToolSet, OutputInterface<string, string, never>>;
};

/**
 * Chat Completions option paths an operator may not set (design D5): the
 * adapter spreads unknown keys over them into the request body, so any of
 * them would retarget the request — the wire's model identifier, its own raw
 * output-limit field, and its tool choice. `max_tokens` in particular stays
 * the catalog output limit's seat (D17), never an option's. Stripped from the
 * operator's record before composition, so no value (including `null`)
 * reaches the request.
 */
const COMPLETIONS_RESERVED_PROVIDER_OPTION_PATHS: ReadonlyArray<string> = [
  'model',
  'max_tokens',
  'tool_choice',
];

/**
 * The name this client presents and composes under: the configured provider
 * name for a transport composed over this wire (the Go client's
 * `opencode-go`), the wire's own name otherwise.
 */
function configuredProviderName(
  config: OpenAICompletionsModelClientConfig,
): string {
  return config.provider ?? COMPATIBLE_PROVIDER_NAME;
}

/**
 * The option namespace the adapter derives from a provider name: it
 * camel-cases the name's `-`/`_` boundaries and reads the record under that
 * key (`@ai-sdk/openai-compatible`'s `toCamelCase(providerOptionsName)`), so
 * the operator's options are composed under whatever namespace belongs to the
 * configured name — `openaiCompletions` for this wire's own name,
 * `opencodeGo` for the Go transport's — never a second hardcoded literal.
 */
function providerOptionsNamespace(providerName: string): string {
  return providerName.replaceAll(/[_-]([a-z])/g, (boundary) =>
    boundary.slice(1).toUpperCase(),
  );
}

/**
 * One composed record under the configured provider name's namespace — the
 * camel-case the adapter derives from it, not the adapter's own
 * `openaiCompatible` key — for a streaming and a structured-generation
 * request alike. An empty composition contributes nothing, so a request that
 * composes to nothing sends exactly the body it sent before this layer.
 */
function completionsProviderOptions(
  config: OpenAICompletionsModelClientConfig,
  composed: ProviderOptionRecord | undefined,
): Pick<Parameters<typeof streamText>[0], 'providerOptions'> {
  return composed === undefined
    ? {}
    : {
        providerOptions: {
          [providerOptionsNamespace(configuredProviderName(config))]: composed,
        },
      };
}

function composeCompletionsOptions(
  config: OpenAICompletionsModelClientConfig,
  input: ModelStreamInput,
): Pick<Parameters<typeof streamText>[0], 'providerOptions'> {
  // Composed request options (provider-api-selection D5): the operator's
  // object under the run's effort as `reasoningEffort`, no defaults and no
  // invariants on this wire.
  return completionsProviderOptions(
    config,
    composeProviderOptions({
      operator: config.providerOptions,
      ...(input.effort !== undefined && {
        effort: { reasoningEffort: input.effort },
      }),
      reservedPaths: COMPLETIONS_RESERVED_PROVIDER_OPTION_PATHS,
    }),
  );
}

/**
 * The structured-generation path's options: the same operator record and
 * reserved stripping as streaming, and nothing else — `ModelObjectInput`
 * carries no effort, and this wire defaults no option and pins no invariant
 * (provider-api-selection: the entry's options reach every language-model
 * request). Composes to nothing for an entry that configures no options,
 * which leaves this path's option-free request exactly as it was.
 */
function composeStructuredProviderOptions(
  config: OpenAICompletionsModelClientConfig,
): Pick<Parameters<typeof streamText>[0], 'providerOptions'> {
  return completionsProviderOptions(
    config,
    composeProviderOptions({
      operator: config.providerOptions,
      reservedPaths: COMPLETIONS_RESERVED_PROVIDER_OPTION_PATHS,
    }),
  );
}

/**
 * Builds the headers for one request, including the product user-agent,
 * optional transport session identity, and rendered operator templates.
 */
type PerCallRequestHeaders = {
  headers: RenderedRequestHeaders['headers'];
  deferred: RenderedRequestHeaders['deferred'];
};

function perCallHeaders(
  config: OpenAICompletionsModelClientConfig,
  chat: ChatIdentity,
  sessionId = renderSessionId(chat),
): PerCallRequestHeaders {
  const rendered = renderRequestHeaders(config.requestHeaders, sessionId);
  const baseHeaders = productUserAgentHeaders(config);

  if (config.sessionHeader !== undefined) {
    const { name, value } = config.sessionHeader(chat, sessionId);
    baseHeaders[name] = value;
  }

  return {
    headers: mergeRequestHeaders(baseHeaders, rendered.headers),
    deferred: rendered.deferred,
  };
}

function credentialFetch(
  config: OpenAICompletionsModelClientConfig,
  sessionId: string,
  rendered: PerCallRequestHeaders,
): CredentialFetch {
  return createCredentialFetch({
    base: config.fetch ?? globalThis.fetch,
    resolver: config.resolver,
    credential: config.requestCredential,
    authorize: bearerAuthorization,
    deferredHeaders: deferredAuthenticationHeaders(rendered),
    sessionId,
  });
}

/** The redirect statuses a response can answer with (the web-read set). */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);

const UNREADABLE_EVENT_MESSAGE =
  'Model request failed: the provider sent a stream event that could not be read.';

/** The redirect's status, when `error` reports one directly or as a retry's last attempt. */
function redirectStatus(error: unknown): number | undefined {
  if (!APICallError.isInstance(error)) return undefined;
  const status = error.statusCode;

  return status !== undefined && REDIRECT_STATUSES.has(status)
    ? status
    : undefined;
}

/**
 * Maps a failure the streaming request reported onto the wire's failure
 * contract (design D3): a redirect and an event the adapter could not read
 * become fresh errors carrying none of the response or the event — no quoted
 * text, no `cause` (D4) — and an error envelope delivered inside the stream,
 * which the adapter hands over as a plain object, becomes an `Error` with its
 * parsed message and nothing else. Every other `Error` passes unchanged: its
 * message is the endpoint's parsed message, the status text, the SDK's retry
 * summary, or a transport failure's, all of which the contract keeps.
 */
function boundCompletionsFailure(error: unknown): Error {
  if (error instanceof ProviderFailure) return error;

  const status = redirectStatus(error);

  if (status !== undefined) {
    return new Error(
      `Model request failed: the provider answered with a redirect (HTTP ${status}), which is not followed.`,
    );
  }

  if (
    JSONParseError.isInstance(error) ||
    TypeValidationError.isInstance(error)
  ) {
    return new Error(UNREADABLE_EVENT_MESSAGE);
  }

  if (error instanceof Error) return error;

  // A non-`Error` is the `error` value of an in-stream event. The adapter
  // validates it as an envelope only when the event carries no `choices`, so
  // a string or a message-less object also arrives here (design D3 step 5).
  if (isRecord(error) && isString(error['message'])) {
    return new Error(error['message']);
  }

  return new Error(UNREADABLE_EVENT_MESSAGE);
}

/**
 * The streaming request's own error handler, always installed (design D2):
 * the bounded failure reaches the caller's handler, or, for a caller that
 * supplies none, the console the AI SDK's default handler would have printed
 * the unbounded one to.
 */
function reportBoundedFailure(
  onError: StreamTextOnErrorCallback | undefined,
  failureOptions: Parameters<typeof classifiedFailure>[1],
): StreamTextOnErrorCallback {
  return ({ error }) => {
    const bounded = classifiedFailure(error, failureOptions);

    if (onError === undefined) {
      console.error(bounded);

      return;
    }

    return onError({ error: bounded });
  };
}

/**
 * Routes text, reasoning, and tool-call metadata off `onChunk`. Reasoning
 * rides `onChunk`, which the SDK reaches only after it has already repaired
 * (refused) a call, so the gate holds refusal reports and executions until
 * `onChunk` passes the call's own part (#1184), and releases whatever it still
 * holds once the stream finishes, fails, or aborts, so no call outlives its
 * stream.
 *
 * Unlike the Responses and Messages wires, this one has no `fullStream`
 * consumer: the adapter never puts metadata on a text part, so `onChunk`'s
 * delta is the whole text seam. It emits ONE constant text id per provider
 * response, and `onChunk` sees neither a step number nor a part start, so the
 * id cannot be step-scoped here. That is harmless: consecutive text parts are
 * always separated by a tool part — a step that only wrote text ends the tool
 * loop — so a text id can never name two parts the collector could merge.
 * The call's own metadata (`thoughtSignature`) does ride `onChunk`, and is
 * reported before `gate.reach`, so the run holds it before the call executes
 * or is refused (design A7).
 */
function applyChunkDelivery(
  streamOptions: StreamOptions,
  input: ModelStreamInput,
  gate: ToolCallGate,
): void {
  if (!hasStreamChannel(input)) return;
  streamOptions.onChunk = ({ chunk }) => {
    forwardChunk(chunk, input);

    if (chunk.type === 'tool-call') gate.reach(chunk.toolCallId);
  };

  // The gate reports refusals synchronously when it is reached, so it must be
  // attached whenever `onChunk` is the channel that reports a call.
  if (!input.onReasoningDelta && !input.onToolCallMetadata && !input.onToolCall)
    return;
  gate.attach();
  const { onFinish, onError, onAbort } = streamOptions;
  streamOptions.onFinish = (event) => {
    gate.close();

    return onFinish?.(event);
  };

  streamOptions.onError = (event) => {
    gate.close();

    return onError?.(event);
  };

  streamOptions.onAbort = (event) => {
    gate.close();

    return onAbort?.(event);
  };
}

/**
 * In thinking mode, DeepSeek rejects a request whose current turn holds an
 * assistant tool-call message without `reasoning_content` ("must be passed
 * back"). A gateway such as OpenCode Go balances one model across upstreams,
 * and some of them answer a tool-call step with no reasoning at all; the
 * adapter then omits the field, and the next step fails whenever it lands on
 * an upstream that enforces the rule. An empty `reasoning_content` satisfies
 * it. Only a request carrying an effort asks for thinking, so other
 * endpoints never receive the field.
 */
function markReasoninglessToolCalls(
  message: LanguageModelV3Message,
): LanguageModelV3Message {
  if (
    message.role !== 'assistant' ||
    !message.content.some((part) => part.type === 'tool-call') ||
    message.content.some(
      (part) => part.type === 'reasoning' && part.text.length > 0,
    )
  ) {
    return message;
  }

  const options = message.providerOptions;

  return {
    ...message,
    providerOptions: {
      ...options,
      // The adapter spreads this namespace onto the serialized message.
      openaiCompatible: { ...options?.openaiCompatible, reasoning_content: '' },
    },
  };
}

function applyToolCallReasoningReplay(
  streamOptions: StreamOptions,
  input: ModelStreamInput,
): void {
  if (input.effort === undefined) return;
  streamOptions.model = wrapLanguageModel({
    model: streamOptions.model,
    middleware: {
      specificationVersion: 'v3',
      transformParams: ({ params }) =>
        Promise.resolve({
          ...params,
          prompt: params.prompt.map(markReasoninglessToolCalls),
        }),
    },
  });
}

function prepareOpenAICompatibleStream(
  streamOptions: StreamOptions,
  input: ModelStreamInput,
  config: OpenAICompletionsModelClientConfig,
  gate: ToolCallGate,
) {
  applyToolCallingOptions(streamOptions, input, gate);
  // The adapter serializes tool content as text, so tool-result images move
  // into a user message here and on opencode-go (vision-media D6).
  installStepPreparation(streamOptions, input, config, {
    moveToolMedia: true,
  });
  applyToolCallReasoningReplay(streamOptions, input);
  applyRequestUsageCallback(streamOptions, input);
  applyChunkDelivery(streamOptions, input, gate);

  return deferTerminalCallbacks(streamOptions);
}

function completionsFailureOptions(
  config: OpenAICompletionsModelClientConfig,
  abortSignal?: AbortSignal,
) {
  return {
    provider:
      config.providerType ?? config.provider ?? COMPATIBLE_PROVIDER_NAME,
    classify: classifyCompletions,
    sanitize: boundCompletionsFailure,
    abortSignal,
    firstTokenTimeoutSeconds: config.firstTokenTimeoutSeconds,
  };
}

/**
 * Wraps the stream's `onError` so the Run learns of a send that broke after a
 * complete tool-call part at the `error` part, before any deferred callback
 * (continue-after-broken-send D1). This wire binds no terminal queue, so the
 * wrapper is its only early seam.
 */
function captureSendFailure(
  streamOptions: StreamOptions,
  input: ModelStreamInput,
  failureOptions: Parameters<typeof classifiedFailure>[1],
) {
  return captureRequestFailure(
    streamOptions,
    (error) => classifiedFailure(error, failureOptions),
    input.onSendFailed,
  );
}

type OpenAICompatibleStreamContext = {
  config: OpenAICompletionsModelClientConfig;
  input: ModelStreamInput;
  provider: OpenAICompatibleProvider;
  requestFetch: CredentialFetch;
  settlement: AbortSettlement;
  failureOptions: Parameters<typeof classifiedFailure>[1];
  rendered: PerCallRequestHeaders;
};

function buildOpenAICompatibleStreamOptions({
  config,
  input,
  provider,
  requestFetch,
  settlement,
  failureOptions,
  rendered,
}: OpenAICompatibleStreamContext): StreamOptions {
  const streamOptions: StreamOptions = {
    model: provider(config.providerModelId),
    messages: input.messages,
    system: input.system,
    abortSignal: input.abortSignal,
    onError: reportBoundedFailure(input.onError, failureOptions),
    onAbort: settlement.onAbort,
    onFinish: createModelStreamFinishCallback(input.onFinish),
    headers: rendered.headers,
    experimental_telemetry: agentTelemetry(input.chat),
    ...composeCompletionsOptions(config, input),
    maxOutputTokens: config.maxOutputTokens,
    maxRetries: 0,
  };

  applyRequestRecovery(streamOptions, input, {
    ...failureOptions,
    recoverCredential: requestFetch.recover,
  });

  return streamOptions;
}

function runOpenAICompatibleStream(
  config: OpenAICompletionsModelClientConfig,
  dependencies: OpenAICompletionsModelClientDependencies,
  input: ModelStreamInput,
) {
  const sessionId = renderSessionId(input.chat);
  const rendered = perCallHeaders(config, input.chat, sessionId);
  const requestFetch = credentialFetch(config, sessionId, rendered);

  const provider = createOpenAICompatibleProvider(
    config,
    dependencies,
    requestFetch,
  );

  const settlement = trackAbortSettlement(input);
  const failureOptions = completionsFailureOptions(config, input.abortSignal);

  const streamOptions = buildOpenAICompatibleStreamOptions({
    config,
    input,
    provider,
    requestFetch,
    rendered,
    settlement,
    failureOptions,
  });

  const terminals = prepareOpenAICompatibleStream(
    streamOptions,
    input,
    config,
    createToolCallGate(),
  );

  const sanitize = captureSendFailure(streamOptions, input, failureOptions);

  return awaitSettlementAfter(
    dependencies.streamText(streamOptions),
    settlement,
    sanitize,
    terminals,
  );
}

function createOpenAICompatibleProvider(
  config: OpenAICompletionsModelClientConfig,
  dependencies: OpenAICompletionsModelClientDependencies,
  fetcher: CredentialFetch,
): OpenAICompatibleProvider {
  return dependencies.createOpenAICompatible({
    name: configuredProviderName(config),
    baseURL: config.baseUrl,
    apiKey: KEYLESS_PLACEHOLDER_API_KEY,
    includeUsage: config.includeUsage ?? true,
    ...(config.headers && { headers: config.headers }),
    fetch: fetcher,
  });
}

/** Builds structured generation against the Completions wire. */
function createCompletionsObjectGenerator(
  config: OpenAICompletionsModelClientConfig,
  dependencies: OpenAICompletionsModelClientDependencies,
) {
  return <OBJECT>(input: ModelObjectInput<OBJECT>) => {
    const sessionId = renderSessionId(input.chat);
    const rendered = perCallHeaders(config, input.chat, sessionId);
    const requestFetch = credentialFetch(config, sessionId, rendered);

    const provider = createOpenAICompatibleProvider(
      config,
      dependencies,
      requestFetch,
    );

    const failureOptions = completionsFailureOptions(config, input.abortSignal);

    return generateToolBoundObject(
      withRequestRecovery(provider(config.providerModelId), {
        ...failureOptions,
        firstTokenTimeoutSeconds: config.firstTokenTimeoutSeconds,
        bufferWholeSend: true,
        recoverCredential: requestFetch.recover,
      }),
      input,
      {
        headers: rendered.headers,
        ...composeStructuredProviderOptions(config),
        ...(config.maxOutputTokens !== undefined && {
          maxOutputTokens: config.maxOutputTokens,
        }),
      },
    ).catch((error: unknown) => {
      throw classifiedFailure(error, failureOptions);
    });
  };
}

/**
 * Creates the declared Chat Completions wire client for an OpenAI-compatible
 * provider entry, or the wire client composed over it by OpenCode Go.
 */
export function createOpenAICompletionsModelClient(
  config: OpenAICompletionsModelClientConfig,
  dependencies: OpenAICompletionsModelClientDependencies = {
    createOpenAICompatible,
    streamText,
  },
): ModelClient {
  const providerName = configuredProviderName(config);

  return {
    model: config.modelId,
    provider: providerName,
    contextWindowTokens: config.contextWindowTokens,
    ...(config.pricing !== undefined && { pricing: config.pricing }),
    ...(config.billing !== undefined && { billing: config.billing }),
    ...(config.compactionThresholdTokens !== undefined && {
      compactionThresholdTokens: config.compactionThresholdTokens,
    }),
    ...(config.input !== undefined && { input: config.input }),
    streamText: (input: ModelStreamInput) =>
      runOpenAICompatibleStream(config, dependencies, input),
    generateObject: createCompletionsObjectGenerator(config, dependencies),
  };
}
