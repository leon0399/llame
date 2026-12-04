import { canonicalUrl } from './output';
import { type ResultRemoval } from './removal';
import { type ToolContext } from '../types';

export const WEB_SEARCH_FAILURE_CLASSES = [
  'auth',
  'rate_limited',
  'challenge',
  'timeout',
  'ungrounded',
  'unsupported',
  'upstream_error',
] as const;

export type FailureClass = (typeof WEB_SEARCH_FAILURE_CLASSES)[number];

const FAILURE_MESSAGES: Record<FailureClass, string> = {
  auth: 'The web search engine rejected authentication.',
  rate_limited: 'The web search engine rate limited the request.',
  challenge: 'The web search engine presented a challenge.',
  timeout: 'The web search engine timed out.',
  ungrounded: 'The web search engine returned an ungrounded answer.',
  unsupported: 'The web search engine does not accept this query.',
  upstream_error: 'The web search engine failed upstream.',
};

/** A fixed, non-disclosing engine failure. */
export class EngineFailure extends Error {
  readonly failureClass: FailureClass;
  constructor(failureClass: FailureClass) {
    super(FAILURE_MESSAGES[failureClass]);
    this.name = 'EngineFailure';
    this.failureClass = failureClass;
  }
}

export type RawResult = {
  readonly title: string;
  readonly url: string;
  readonly snippet?: string;
  readonly published?: string;
};

export type RawCitation = { readonly url: string; readonly title?: string };

/** The grounded answer an `aggregate` attaches from one of its answer children. */
export type RawAnswer = {
  readonly engine: string;
  readonly answer: string;
  readonly citations: ReadonlyArray<RawCitation>;
};

export type ResultOutcome = {
  readonly kind: 'results';
  readonly results: ReadonlyArray<RawResult>;
  readonly notes?: ReadonlyArray<string>;
  /** Answers that an `aggregate` attaches from its answer children, in child order. */
  readonly answers?: ReadonlyArray<RawAnswer>;
};

export type AnswerOutcome = {
  readonly kind: 'answer';
  readonly answer: string;
  readonly citations: ReadonlyArray<RawCitation>;
  /** Engine notes that accompany a grounded answer, as for a result list. */
  readonly notes?: ReadonlyArray<string>;
};

export type EmptyOutcome = {
  readonly kind: 'empty';
  readonly notes?: ReadonlyArray<string>;
};

export type EngineOutcome = ResultOutcome | AnswerOutcome | EmptyOutcome;

export type EngineRequest = {
  readonly query: string;
  /** The model's goal for this search; engines without the field ignore it. */
  readonly objective: string | undefined;
  /**
   * The engines this call runs, in order, instead of the configured chain. The
   * tool has already checked each id against the configured engines.
   */
  readonly engines?: ReadonlyArray<string>;
  readonly recency: 'day' | 'week' | 'month' | 'year' | undefined;
  readonly limit: number;
  readonly signal: AbortSignal;
  readonly userAgent: string | undefined;
  readonly chatId: string;
  /**
   * Removes the entries the call excludes — a `read` reject clause, or a
   * `-site:` host of the query — before the chain or an aggregate decides.
   */
  readonly removal: ResultRemoval;
  /**
   * Trusted model-client factory for model-hosted engines; absent leaves them
   * failing closed.
   */
  readonly modelClients?: ToolContext['modelClients'];
};

export type Engine = (request: EngineRequest) => Promise<EngineOutcome>;

export type EngineLookup = (id: string) => Engine;

export function throwAbort(signal: AbortSignal): never {
  if (signal.reason instanceof Error) throw signal.reason;
  throw new DOMException('The web search was aborted.', 'AbortError');
}

export function canonicalizeResults(
  results: ReadonlyArray<RawResult>,
): Array<RawResult> {
  return results.flatMap((result) => {
    const url = canonicalUrl(result.url);

    return url === undefined ? [] : [{ ...result, url }];
  });
}

/**
 * The key that makes two spellings of one page the same result: the canonical
 * URL without a leading `www.` and without a trailing `/`.
 */
export function groupingKey(rawUrl: string): string {
  const url = new URL(rawUrl);

  if (url.hostname.startsWith('www.'))
    url.hostname = url.hostname.slice('www.'.length);

  if (url.pathname.endsWith('/')) url.pathname = url.pathname.slice(0, -1);

  return url.href;
}

/**
 * The first `limit` results that differ by grouping key, first spelling wins,
 * so a repeated page does not use a slot of the fetch bound.
 */
export function distinctResults(
  results: ReadonlyArray<RawResult>,
  limit: number,
): Array<RawResult> {
  const seen = new Set<string>();
  const distinct: Array<RawResult> = [];

  for (const result of results) {
    if (distinct.length === limit) break;
    const key = groupingKey(result.url);

    if (seen.has(key)) continue;
    seen.add(key);
    distinct.push(result);
  }

  return distinct;
}

export function canonicalizeCitations(
  citations: ReadonlyArray<RawCitation>,
): Array<RawCitation> {
  const seen = new Set<string>();

  return citations.flatMap((citation) => {
    const url = canonicalUrl(citation.url);

    if (url === undefined || seen.has(url)) return [];
    seen.add(url);

    return [{ ...citation, url }];
  });
}

/**
 * Whether a hosted answer is grounded: it has visible text and cites at least
 * one URL. An attached answer's citations are already canonicalized by the
 * aggregate that produced it and again by the output layer.
 */
export function isGrounded(
  answer: string,
  citations: ReadonlyArray<RawCitation>,
): boolean {
  return answer.trim() !== '' && citations.length > 0;
}
