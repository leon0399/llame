import type { ModelFailure } from '../model-client';
import { createAnthropic, type AnthropicProvider } from '@ai-sdk/anthropic';
import {
  APICallError,
  InvalidArgumentError,
  type LanguageModelV3,
} from '@ai-sdk/provider';
import { generateObject, NoOutputGeneratedError, streamText } from 'ai';
import { isNumber, isRecord, isString } from '@workspace/runtime-safety';

import {
  agentTelemetry,
  type BillingMode,
  createModelStreamFinishCallback,
  type ModelClient,
  type ModelObjectInput,
  type ModelStreamInput,
  type ModelStreamResult,
} from '../model-client';
import type { ModelInput, TokenPrice } from '../model-catalog';
import { installStepPreparation } from '../step-composer';
import {
  composeProviderOptions,
  type ProviderOptionRecord,
} from '../provider-options';
import {
  mergeRequestHeaders,
  renderRequestHeaders,
  renderSessionId,
  type RequestHeaderTemplates,
  type RenderedRequestHeaders,
} from '../request-headers';
import {
  createCredentialFetch,
  deferredAuthenticationHeaders,
  type CredentialFetch,
  type CredentialResolverPort,
  type RequestCredential,
} from '../../credential-store/credential-request';
import {
  KEYLESS_PLACEHOLDER_API_KEY,
  productUserAgentHeaders,
} from '../openai-model-client';
import {
  applyToolCallingOptions,
  runStreamChannel,
} from '../streaming/stream-channel';
import { createToolCallGate } from '../streaming/tool-call-gate';
import { applyRequestUsageCallback } from '../streaming/request-usage';
import {
  applyRequestRecovery,
  withRequestRecovery,
} from '../request-recovery/request-recovery';
import { ProviderFailure } from '../provider-failure/provider-failure';
import { classifyAnthropic } from '../provider-failure/classify-anthropic';
import { classifiedFailure } from '../provider-failure/provider-failure-middleware';

/**
 * The default Messages endpoint, the `baseURL` the adapter falls back to when
 * the entry configures none. The client always passes a base URL explicitly —
 * this constant or the configured value — so an ambient `ANTHROPIC_BASE_URL`
 * can never move a request off the configured destination
 * (anthropic-provider D3).
 */
export const ANTHROPIC_DEFAULT_BASE_URL = 'https://api.anthropic.com/v1';

/** The adapter namespace the Messages wire's composed options ride under. */
const MESSAGES_PROVIDER_NAME = 'anthropic-messages';

/**
 * Messages option paths an operator may not set (anthropic-provider D5):
 * server-side execution on another model (`fallbacks`), tools outside Stead's
 * gate (`mcpServers`), a provider-side container identifier every owner's
 * requests would share (`container`), and the thinking block binding Stead
 * itself owns (`thinking.blockBinding` — an operator value would otherwise
 * reach the adapter as a type-less thinking object on an entry without
 * `reasoning`). Stripped from the operator's record before composition, so no
 * value (including `null`) reaches the request.
 */
const MESSAGES_RESERVED_PROVIDER_OPTION_PATHS: ReadonlyArray<string> = [
  'fallbacks',
  'mcpServers',
  'container',
  'thinking.blockBinding',
];

/**
 * The request-level client defaults (anthropic-provider D7/D11): the
 * provider's default `ephemeral` lifetime on every request, plus adaptive
 * thinking with summarized display whenever the entry declares a `reasoning`
 * vocabulary — the declaration is the switch, mirrored from Claude Code.
 */
const MESSAGES_DEFAULTS: ProviderOptionRecord = {
  cacheControl: { type: 'ephemeral' },
};

const MESSAGES_REASONING_DEFAULTS: ProviderOptionRecord = {
  ...MESSAGES_DEFAULTS,
  thinking: { type: 'adaptive', display: 'summarized' },
};

/**
 * Client-owned options no operator value — `null` included — can remove or
 * replace (D5): the adapter's reasoning-replay switch stays on, and Stead's
 * drop-on-prefix-mismatch instruction (D10) rides the adaptive thinking shape
 * only, since that is the only shape the pinned adapter carries it on.
 */
const MESSAGES_INVARIANTS: ProviderOptionRecord = { sendReasoning: true };

const MESSAGES_ADAPTIVE_INVARIANTS: ProviderOptionRecord = {
  ...MESSAGES_INVARIANTS,
  thinking: { blockBinding: { prefixMismatchBehavior: 'drop_block' } },
};

/**
 * `maxRetries: 0` on both AI SDK calls (anthropic-provider D14): a failed
 * request is bounded and settled, never re-attempted — no repeated spend, no
 * credential substitution, and no fallback to another provider or type. The
 * run lifecycle owns any retry decision.
 */
const NO_AUTOMATIC_RETRY = 0;

/**
 * One composed record under this adapter's `anthropic` namespace — the
 * namespace `@ai-sdk/anthropic` reads its own options from — for a streaming
 * and a structured-generation request alike. An empty composition contributes
 * nothing, so a request that composes to nothing sends exactly the body it
 * would have sent before this layer.
 */
function messagesProviderOptions(
  composed: ProviderOptionRecord | undefined,
): Pick<Parameters<typeof streamText>[0], 'providerOptions'> {
  return composed === undefined
    ? {}
    : { providerOptions: { anthropic: composed } };
}

export type AnthropicModelClientConfig = {
  requestCredential: RequestCredential;
  resolver: CredentialResolverPort | null;
  /**
   * The provider callable's explicit `baseURL`: the entry's configured value,
   * or {@link ANTHROPIC_DEFAULT_BASE_URL} when it configures none
   * (anthropic-provider D3). Always present — the factory supplies the
   * default — so the adapter's `ANTHROPIC_BASE_URL` environment fallback never
   * applies.
   */
  baseUrl: string;
  providerModelId: string;
  modelId: string;
  /** Original configured provider type used for failure classification. */
  providerType?: string;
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
  pricing?: TokenPrice;
  billing?: BillingMode;
  compactionThresholdTokens?: number;
  /** Catalog `models[].input`; absent means `['text']`. */
  input?: ReadonlyArray<ModelInput>;
  /**
   * Operator-authored provider-native options, keyed as the adapter documents
   * them (provider-api-selection): carried by the factory from the model entry
   * and composed at request time rather than sent verbatim — with the run's
   * effort on a streaming request, alone on a structured-generation one. The
   * thinking block binding and the server-side execution keys are stripped
   * before composition.
   */
  providerOptions?: ProviderOptionRecord;
  requestHeaders: RequestHeaderTemplates;
  /** Fixed-account transports may reject redirects before credentials leave the gateway. */
  fetch?: typeof globalThis.fetch;
  /**
   * Whether the model entry declares a `reasoning` vocabulary: only then does
   * the client default the adapter's thinking option to adaptive thinking with
   * summarized display (anthropic-provider D11). An entry without one sends no
   * thinking configuration at all, leaving the model's own default in force.
   */
  reasoningDeclared: boolean;
  /** Optional catalog output limit, forwarded as the request's `maxOutputTokens` setting. */
  maxOutputTokens?: number;
  firstTokenTimeoutSeconds?: number;
};

/**
 * Test seam (anti-slop/no-module-mocking): overrides the AI SDK's
 * provider-factory, streaming entry point, and structured-generation entry
 * point instead of module-mocking `@ai-sdk/anthropic`/`ai`. Production call
 * sites never pass this — the default is the real SDK.
 */
export type AnthropicModelClientDependencies = {
  createAnthropic: typeof createAnthropic;
  streamText: (options: Parameters<typeof streamText>[0]) => ModelStreamResult;
  generateObject: typeof generateObject;
};

/**
 * The composed thinking object's `type` when it names one. This is the client
 * reading its own composition — never the operator's raw record — because the
 * drop instruction may only ride the adaptive shape the adapter carries it on.
 */
function readThinkingType(
  composed: ProviderOptionRecord | undefined,
): string | undefined {
  const thinking = composed?.['thinking'];

  if (!isRecord(thinking)) return undefined;
  const type = thinking['type'];

  return isString(type) ? type : undefined;
}

/**
 * Removes a `thinking` key that holds an empty record: after the reserved
 * binding is stripped, an operator's binding-only `thinking` object on an
 * entry with no thinking default composes to nothing, and the adapter's
 * thinking union admits no empty shape (it would fail the request explicitly).
 * An empty object carries no instruction, so dropping it is "carries no
 * thinking configuration", not a rewrite.
 */
function dropEmptyThinking(
  composed: ProviderOptionRecord | undefined,
): ProviderOptionRecord | undefined {
  const thinking = composed?.['thinking'];

  if (!isRecord(thinking) || Object.keys(thinking).length > 0) {
    return composed;
  }

  const { thinking: _dropped, ...rest } = composed ?? {};

  return Object.keys(rest).length === 0 ? undefined : rest;
}

/**
 * One request's options, composed under a single precedence
 * (anthropic-provider D5): the client defaults (the cache control on every
 * request, plus adaptive thinking when the entry declares `reasoning`), the
 * operator's object with its reserved paths stripped, the run's resolved
 * effort in the adapter's effort option, and the client's invariants —
 * reason-replay always on, and the drop instruction when the composed thinking
 * object is the adaptive shape. `null` at any depth removes a default and
 * cannot remove an invariant; a value the adapter rejects fails the request
 * explicitly; unknown keys pass through for the adapter to drop or forward.
 *
 * `effort` is the run's resolved token, passed verbatim (no Stead vocabulary
 * and no translation); a structured-generation request carries none, so only
 * the operator's own effort key can reach the adapter there.
 */
function composeMessagesOptions(
  config: AnthropicModelClientConfig,
  effort: string | undefined,
): ProviderOptionRecord | undefined {
  const base = composeProviderOptions({
    defaults: config.reasoningDeclared
      ? MESSAGES_REASONING_DEFAULTS
      : MESSAGES_DEFAULTS,
    ...(config.providerOptions !== undefined && {
      operator: config.providerOptions,
    }),
    ...(effort !== undefined && { effort: { effort } }),
    reservedPaths: MESSAGES_RESERVED_PROVIDER_OPTION_PATHS,
  });

  return dropEmptyThinking(
    composeProviderOptions({
      ...(base !== undefined && { operator: base }),
      invariants:
        readThinkingType(base) === 'adaptive'
          ? MESSAGES_ADAPTIVE_INVARIANTS
          : MESSAGES_INVARIANTS,
    }),
  );
}

/** The HTTP status an SDK error carries, when it carries one directly. */
function directHttpStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const statusCode = error['statusCode'];

  return isNumber(statusCode) ? statusCode : undefined;
}

/**
 * The abort-shaped error names `@ai-sdk/provider-utils` itself classifies as
 * an aborted request (`isAbortError`): the stream result's `text` and
 * `consumeStream` reject with the abort signal's own reason, so a consumer
 * that recognizes a rejection as an abort keeps doing so. The reason is
 * Stead's own — a `DOMException`, `AbortSignal.timeout()`'s `TimeoutError`,
 * Next.js's `ResponseAborted` — never bytes from a provider, so the identity
 * discloses nothing upstream.
 */
const ABORT_ERROR_NAMES: ReadonlyArray<string> = [
  'AbortError',
  'TimeoutError',
  'ResponseAborted',
];

/**
 * Whether `error` is a failure Stead, the adapter, or the AI SDK authored
 * locally, whose message cannot have come from an upstream payload — the only
 * status-less failures that may keep their own diagnostic:
 *
 * - `InvalidArgumentError`: the adapter's option-value rejection, raised
 *   before any request (e.g. an invalid `effort`) — the actionable operator
 *   diagnostic the run keeps (D14).
 * - `NoOutputGeneratedError`: the AI SDK's own marker for a result that ended
 *   without output — how a response that parses to no Messages event at all
 *   surfaces. The SDK builds its fixed text ("No output generated…") itself,
 *   never from response bytes, and it is the marker every wire's client
 *   surfaces on the result's `text` channel.
 * - an abort-shaped rejection: see {@link ABORT_ERROR_NAMES}.
 *
 * Everything else status-less — a transport failure, a malformed (or
 * truncated) event arriving after the stream started, a rejection nothing
 * recognizes — carries upstream or endpoint text in its message, its cause,
 * or its own payload (the malformed event's `JSONParseError` spells the raw
 * event data out in `.text` as well as its message), and is bounded by the
 * caller.
 */
function isLocalFailure(error: ModelFailure): error is Error {
  return (
    InvalidArgumentError.isInstance(error) ||
    NoOutputGeneratedError.isInstance(error) ||
    (error instanceof Error && ABORT_ERROR_NAMES.includes(error.name))
  );
}

/**
 * Replaces a provider failure with a bounded message before it enters the run
 * lifecycle (anthropic-provider D14): the endpoint's error body can echo
 * request details, so no upstream text is forwarded — only the class of
 * failure. A failure carrying an HTTP status maps by that status.
 *
 * A status-less failure is bounded too: a transport failure, a malformed (or
 * truncated) event arriving after the stream started, and a rejection nothing
 * recognizes all carry upstream or endpoint text in their message, their
 * cause, or their own payload — a transport `APICallError` even holds the
 * values of the request Stead sent. Only the failures {@link isLocalFailure}
 * recognizes pass through unchanged, because Stead, the adapter, or the AI
 * SDK authored their text.
 */
function sanitizeAnthropicError(error: unknown): Error {
  if (error instanceof ProviderFailure) return error;

  const statusCode = directHttpStatus(error);

  if (statusCode === undefined) {
    if (isLocalFailure(error)) return error;

    // A status-less `APICallError` is the SDK's transport wrapper: its message
    // names the underlying cause ("Cannot connect to API: …") and its
    // `requestBodyValues` holds the request — neither may be forwarded.
    return new Error(
      APICallError.isInstance(error)
        ? 'Anthropic request failed: the endpoint could not be reached.'
        : 'Anthropic request failed.',
    );
  }

  // The numeric status is not sensitive, and callers that classify a failure
  // (a hosted web search engine) read it from the bounded error.
  return Object.assign(new Error(anthropicStatusMessage(statusCode)), {
    statusCode,
  });
}

function anthropicStatusMessage(statusCode: number): string {
  switch (statusCode) {
    case 401:
      return 'Anthropic authentication failed: the configured credential was rejected.';
    case 404:
      return 'Anthropic request failed: unknown model or endpoint.';
    case 429:
      return 'Anthropic rate limit reached. Retry manually later.';
    case 400:
      return 'Anthropic request rejected: invalid model or request option.';
    default:
      return 'Anthropic request failed.';
  }
}

function anthropicFailureOptions(
  config: AnthropicModelClientConfig,
  abortSignal: AbortSignal | undefined,
) {
  return {
    provider: config.providerType ?? 'anthropic',
    classify: classifyAnthropic,
    sanitize: sanitizeAnthropicError,
    abortSignal,
  };
}

function classifiedAnthropicFailure(
  error: ModelFailure,
  config: AnthropicModelClientConfig,
  abortSignal: AbortSignal | undefined,
): ModelFailure {
  if (isLocalFailure(error)) return error;

  return classifiedFailure(error, anthropicFailureOptions(config, abortSignal));
}

function credentialFetch(
  config: AnthropicModelClientConfig,
  sessionId: string,
  rendered: RenderedRequestHeaders,
): CredentialFetch {
  return createCredentialFetch({
    base: config.fetch ?? globalThis.fetch,
    resolver: config.resolver,
    credential: config.requestCredential,
    authorize: (headers, key) => headers.set('x-api-key', key),
    deferredHeaders: deferredAuthenticationHeaders(rendered),
    sessionId,
  });
}

function createAnthropicProvider(
  config: AnthropicModelClientConfig,
  dependencies: AnthropicModelClientDependencies,
  fetcher: CredentialFetch,
): AnthropicProvider {
  return dependencies.createAnthropic({
    apiKey: KEYLESS_PLACEHOLDER_API_KEY,
    baseURL: config.baseUrl,
    fetch: fetcher,
  });
}

type AnthropicStreamOptionsInput = {
  provider: AnthropicProvider;
  requestFetch: CredentialFetch;
  config: AnthropicModelClientConfig;
  input: ModelStreamInput;
  onError: ModelStreamInput['onError'];
  rendered: RenderedRequestHeaders;
};

/**
 * Builds one streaming request: the declared Messages wire (anthropic-provider
 * D1), the caller's message/system/abort plumbing, the composed options, the
 * catalog output limit, and the shared tool loop with its tool-call gate.
 * The whole text and reasoning channels — deltas, part metadata, and the
 * provider-invocation-scoped part ids — come off one `fullStream` branch the
 * shared terminal deferral starts for this request: `onChunk` never sees a
 * text part's start or end, so it cannot carry a citation or compaction
 * metadata the part persists (design A7).
 */
function buildStreamOptions({
  provider,
  requestFetch,
  config,
  input,
  onError,
  rendered,
}: AnthropicStreamOptionsInput) {
  const gate = createToolCallGate();

  const streamOptions: Parameters<typeof streamText>[0] & {
    model: LanguageModelV3;
  } = {
    model: provider(config.providerModelId),
    messages: input.messages,
    system: input.system,
    abortSignal: input.abortSignal,
    onError,
    maxRetries: NO_AUTOMATIC_RETRY,
    // Stead's identity rides every request (design D6), per call: the
    // provider-level headers cannot carry it on structured requests.
    headers: mergeRequestHeaders(
      productUserAgentHeaders(config),
      rendered.headers,
    ),
    experimental_telemetry: agentTelemetry(input.chat),
    ...messagesProviderOptions(composeMessagesOptions(config, input.effort)),
    ...(config.maxOutputTokens !== undefined && {
      maxOutputTokens: config.maxOutputTokens,
    }),
  };

  applyToolCallingOptions(streamOptions, input, gate);
  installStepPreparation(streamOptions, input, config);
  applyRequestRecovery(streamOptions, input, {
    ...anthropicFailureOptions(config, input.abortSignal),
    firstTokenTimeoutSeconds: config.firstTokenTimeoutSeconds,
    recoverCredential: requestFetch.recover,
  });
  applyRequestUsageCallback(streamOptions, input);

  return { streamOptions, gate };
}

function runAnthropicStream(
  config: AnthropicModelClientConfig,
  dependencies: AnthropicModelClientDependencies,
  input: ModelStreamInput,
) {
  const sessionId = renderSessionId(input.chat);
  const rendered = renderRequestHeaders(config.requestHeaders, sessionId);
  const requestFetch = credentialFetch(config, sessionId, rendered);
  const provider = createAnthropicProvider(config, dependencies, requestFetch);

  const onError =
    input.onError === undefined
      ? undefined
      : ({ error }: { error: unknown }) =>
          input.onError?.({
            error: classifiedAnthropicFailure(error, config, input.abortSignal),
          });

  const { streamOptions, gate } = buildStreamOptions({
    provider,
    requestFetch,
    config,
    input,
    rendered,
    onError,
  });

  streamOptions.onFinish = createModelStreamFinishCallback(input.onFinish);

  return runStreamChannel({
    streamOptions,
    input,
    gate,
    runStreamText: dependencies.streamText,
    sanitizeError: (error) =>
      classifiedAnthropicFailure(error, config, input.abortSignal),
  });
}

type AnthropicObjectGenerationInput<OBJECT> = {
  readonly config: AnthropicModelClientConfig;
  readonly dependencies: AnthropicModelClientDependencies;
  readonly input: ModelObjectInput<OBJECT>;
  readonly provider: AnthropicProvider;
  readonly rendered: RenderedRequestHeaders;
  readonly requestFetch: CredentialFetch;
};

/**
 * Generates schema-constrained output through SDK JSON mode (D12). The adapter
 * selects the provider format; rejection reaches the plain-text fallback.
 * Uses the streaming defaults and operator options; object input has no
 * run-level effort.
 */
async function generateAnthropicObject<OBJECT>(
  generation: AnthropicObjectGenerationInput<OBJECT>,
): Promise<OBJECT> {
  const { config, dependencies, input, provider, rendered } = generation;

  const result = await dependencies
    .generateObject({
      model: withRequestRecovery(provider(config.providerModelId), {
        ...anthropicFailureOptions(config, input.abortSignal),
        firstTokenTimeoutSeconds: config.firstTokenTimeoutSeconds,
        bufferWholeSend: true,
        recoverCredential: generation.requestFetch.recover,
      }),
      output: 'object',
      schema: input.schema,
      messages: input.messages,
      system: input.system,
      abortSignal: input.abortSignal,
      maxRetries: NO_AUTOMATIC_RETRY,
      headers: mergeRequestHeaders(
        productUserAgentHeaders(config),
        rendered.headers,
      ),
      experimental_telemetry: agentTelemetry(input.chat),
      ...(input.schemaName !== undefined && { schemaName: input.schemaName }),
      ...(input.schemaDescription !== undefined && {
        schemaDescription: input.schemaDescription,
      }),
      ...messagesProviderOptions(composeMessagesOptions(config, undefined)),
      ...(config.maxOutputTokens !== undefined && {
        maxOutputTokens: config.maxOutputTokens,
      }),
    })
    .catch((error: unknown) => {
      throw classifiedAnthropicFailure(error, config, input.abortSignal);
    });

  return result.object;
}

async function runAnthropicObject<OBJECT>(
  config: AnthropicModelClientConfig,
  dependencies: AnthropicModelClientDependencies,
  input: ModelObjectInput<OBJECT>,
): Promise<OBJECT> {
  const sessionId = renderSessionId(input.chat);
  const rendered = renderRequestHeaders(config.requestHeaders, sessionId);
  const requestFetch = credentialFetch(config, sessionId, rendered);
  const provider = createAnthropicProvider(config, dependencies, requestFetch);

  return generateAnthropicObject({
    config,
    dependencies,
    input,
    provider,
    rendered,
    requestFetch,
  });
}

/**
 * Creates a model client that executes the Messages wire for an
 * `anthropic-messages` provider entry — at the Anthropic API when the entry
 * configures no `baseUrl`, or at any Messages-speaking gateway exactly as
 * authored. The wire is fixed by construction, never inferred from the entry's
 * id or host; dispatch follows `type` alone (anthropic-provider D1).
 *
 * `modelId` is the opaque Stead id used for telemetry and API events.
 * `providerModelId` is the server-only model id sent to the provider.
 * @returns A model client that streams text using the configured model
 */
export function createAnthropicModelClient(
  config: AnthropicModelClientConfig,
  dependencies: AnthropicModelClientDependencies = {
    createAnthropic,
    streamText,
    generateObject,
  },
): ModelClient {
  return {
    model: config.modelId,
    provider: MESSAGES_PROVIDER_NAME,
    contextWindowTokens: config.contextWindowTokens,
    ...(config.pricing !== undefined && { pricing: config.pricing }),
    ...(config.billing !== undefined && { billing: config.billing }),
    ...(config.compactionThresholdTokens !== undefined && {
      compactionThresholdTokens: config.compactionThresholdTokens,
    }),
    ...(config.input !== undefined && { input: config.input }),
    streamText: (input: ModelStreamInput) =>
      runAnthropicStream(config, dependencies, input),
    generateObject: <OBJECT>(input: ModelObjectInput<OBJECT>) =>
      runAnthropicObject(config, dependencies, input),
  };
}
