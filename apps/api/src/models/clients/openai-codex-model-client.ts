import { Logger } from '@nestjs/common';
import { createOpenAI } from '@ai-sdk/openai';
import { streamText } from 'ai';
import { isNumber, isRecord } from '@workspace/runtime-safety';

import {
  createOpenAIModelClient,
  type OpenAIModelClientDependencies,
} from '../openai-model-client';
import type { BillingMode, ModelClient } from '../model-client';
import type { ModelInput, TokenPrice } from '../model-catalog';
import type { ProviderOptionRecord } from '../provider-options';
import type { RequestHeaderTemplates } from '../request-headers';
import { ProviderFailure } from '../provider-failure/provider-failure';
import {
  needsLoginMessage,
  type CredentialResolverPort,
} from '../../credential-store/credential-request';

export const CODEX_RESPONSES_BASE_URL = 'https://chatgpt.com/backend-api/codex';

const logger = new Logger('OpenAICodexModelClient');

type OpenAICodexModelClientConfig = {
  credentialName: string;
  resolver: CredentialResolverPort;
  providerModelId: string;
  modelId: string;
  contextWindowTokens: number;
  /**
   * Stead's product token and version (`stead/<version>`), forwarded to the
   * Responses client, which sends it on the per-call headers of every
   * request (design D6). The transport's own fixed provider-level headers are
   * untouched by it.
   */
  userAgent: string;
  /** Startup-resolved operator header templates forwarded to Responses. */
  requestHeaders: RequestHeaderTemplates;
  /**
   * Operator request options (`models[].providerOptions`), forwarded to the
   * Responses client as its inner record: it wraps them under `openai` and
   * strips the wire's reserved paths (design D5).
   */
  providerOptions?: ProviderOptionRecord;
  /** Catalog `models[].maxOutputTokens`, forwarded to every request. */
  maxOutputTokens?: number;
  firstTokenTimeoutSeconds?: number;
  pricing?: TokenPrice;
  billing?: BillingMode;
  compactionThresholdTokens?: number;
  input?: ReadonlyArray<ModelInput>;
};

/**
 * Rejects redirects at the transport: under `redirect: 'manual'` a 3xx comes
 * back as a non-followed response instead of a second request, so neither a
 * fixed transport's headers (the Codex account id) nor a composing client's
 * session header and request body can be carried to wherever a redirect
 * points. Exported for the Go transport, which pins a fixed endpoint the same
 * way and must not follow a hop off it (design D2).
 */
export function rejectRedirects(fetchImplementation: typeof globalThis.fetch) {
  return (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
    fetchImplementation(input, { ...init, redirect: 'manual' });
}

function directHttpStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const statusCode = error['statusCode'];

  return isNumber(statusCode) ? statusCode : undefined;
}

function codexStatusMessage(
  statusCode: number | undefined,
  credentialName: string,
): string {
  if (statusCode === 401 || statusCode === 403)
    return needsLoginMessage(credentialName);

  if (statusCode === 429)
    return 'Codex subscription limit reached. Retry manually later.';

  return 'Codex subscription request failed.';
}

function sanitizeCodexError(error: unknown, credentialName: string): Error {
  if (error instanceof ProviderFailure) return error;
  const statusCode = directHttpStatus(error);

  if (statusCode === 401 || statusCode === 403)
    logger.warn(
      `Codex Credential ${credentialName} needs login; run pnpm --filter api credential:login ${credentialName}`,
    );

  const bounded = new Error(codexStatusMessage(statusCode, credentialName));
  // The numeric status is not sensitive, and callers that classify a failure
  // (a hosted web search engine) read it from the bounded error.

  return statusCode === undefined
    ? bounded
    : Object.assign(bounded, { statusCode });
}

export function createOpenAICodexModelClient(
  config: OpenAICodexModelClientConfig,
  dependencies: OpenAIModelClientDependencies = { createOpenAI, streamText },
): ModelClient {
  return createOpenAIModelClient(
    {
      requestCredential: { kind: 'codex', name: config.credentialName },
      resolver: config.resolver,
      providerModelId: config.providerModelId,
      modelId: config.modelId,
      contextWindowTokens: config.contextWindowTokens,
      userAgent: config.userAgent,
      requestHeaders: config.requestHeaders,
      baseUrl: CODEX_RESPONSES_BASE_URL,
      headers: {
        Accept: 'text/event-stream',
        'OpenAI-Beta': 'responses=experimental',
        Originator: 'stead',
      },
      fetch: rejectRedirects(globalThis.fetch),
      // Client invariant (design D5): the displayable reasoning summary stays
      // pinned because subscription-access-openai-codex mandates persisting
      // that text. No operator value — `null` included — can remove or
      // replace it. The Responses wire adds `store: false` itself (D12).
      providerOptionInvariants: { reasoningSummary: 'auto' },
      providerOptions: config.providerOptions,
      maxOutputTokens: config.maxOutputTokens,
      firstTokenTimeoutSeconds: config.firstTokenTimeoutSeconds,
      generateObject: false,
      provider: 'openai-codex',
      sanitizeError: (error) =>
        sanitizeCodexError(error, config.credentialName),
      ...(config.pricing !== undefined && { pricing: config.pricing }),
      ...(config.billing !== undefined && { billing: config.billing }),
      ...(config.compactionThresholdTokens !== undefined && {
        compactionThresholdTokens: config.compactionThresholdTokens,
      }),
      // The wrapped client omits an undeclared input from its own shape.
      input: config.input,
    },
    dependencies,
  );
}
