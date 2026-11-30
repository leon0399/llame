import {
  cutStringAtCodePointBoundary,
  redactProtectedString,
} from '@workspace/runtime-safety';

import type { RerankOutcome, RerankRequest } from './rerank-client';

/** Cohere accepts at most this many documents per rerank request. */
export const RERANK_MAX_DOCUMENTS_PER_REQUEST = 1000;

type RerankInput = {
  readonly objective?: string;
  readonly query: string;
  readonly cards: ReadonlyArray<{ readonly text: string }>;
  readonly cardBound: number;
  readonly abortSignal?: AbortSignal;
};

/** Protects and bounds each document before chunking to the provider limit. */
export function buildRerankRequests(
  input: RerankInput,
  protectedValues: ReadonlyArray<string>,
): Array<RerankRequest> {
  const protect = (text: string) =>
    redactProtectedString(text, protectedValues);

  const query = protect(input.objective ?? input.query);

  const documents = input.cards.map((card) =>
    cutStringAtCodePointBoundary(protect(card.text), input.cardBound),
  );

  const requests: Array<RerankRequest> = [];

  for (
    let start = 0;
    start < documents.length;
    start += RERANK_MAX_DOCUMENTS_PER_REQUEST
  ) {
    requests.push({
      query,
      documents: documents.slice(
        start,
        start + RERANK_MAX_DOCUMENTS_PER_REQUEST,
      ),
      ...(input.abortSignal !== undefined && { signal: input.abortSignal }),
    });
  }

  return requests;
}

type ScoredOutcome = {
  readonly status: string;
  readonly scores?: ReadonlyMap<number, number>;
};

/** Maps each provider chunk's local document index back to the full card list. */
export function scoresByCardIndex(
  outcomes: ReadonlyArray<ScoredOutcome | RerankOutcome>,
): Map<number, number> {
  const scored = new Map<number, number>();

  outcomes.forEach((outcome, chunk) => {
    if (
      outcome.status !== 'answered' ||
      !('scores' in outcome) ||
      outcome.scores === undefined
    ) {
      return;
    }

    const start = chunk * RERANK_MAX_DOCUMENTS_PER_REQUEST;

    for (const [index, score] of outcome.scores) {
      scored.set(start + index, score);
    }
  });

  return scored;
}
