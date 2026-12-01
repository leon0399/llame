import { describe, expect, it } from 'vitest';

import {
  buildRerankRequests,
  RERANK_MAX_DOCUMENTS_PER_REQUEST,
  scoresByCardIndex,
} from './rerank-requests';

describe('rerank requests', () => {
  it('creates no request for an empty document list', () => {
    expect(
      buildRerankRequests({ query: 'query', cards: [], cardBound: 20 }, []),
    ).toEqual([]);
  });

  it('chunks documents at the provider limit and carries an optional abort signal', () => {
    const cards = Array.from(
      { length: RERANK_MAX_DOCUMENTS_PER_REQUEST + 1 },
      (_, index) => ({
        text: `document-${index}`,
      }),
    );

    const signal = new AbortController().signal;

    const [first, second] = buildRerankRequests(
      { query: 'query', cards, cardBound: 40, abortSignal: signal },
      [],
    );

    expect(first?.documents).toHaveLength(RERANK_MAX_DOCUMENTS_PER_REQUEST);
    expect(first?.documents[0]).toBe('document-0');
    expect(first?.signal).toBe(signal);
    expect(second?.documents).toEqual(['document-1000']);
    expect(second?.signal).toBe(signal);

    const withoutSignal = buildRerankRequests(
      { query: 'query', cards: [{ text: 'document' }], cardBound: 40 },
      [],
    )[0];

    expect(withoutSignal).not.toHaveProperty('signal');
  });

  it('maps answered chunk-local indices and ignores unavailable chunks', () => {
    const scores = scoresByCardIndex([
      {
        status: 'answered',
        model: 'reranker',
        scores: new Map([
          [0, 0.9],
          [4, 0.2],
        ]),
        usage: { inputTokens: 10, outputTokens: 0, costUsd: null },
        latencyMs: 1,
      },
      { status: 'unavailable', reason: 'timeout', latencyMs: 1 },
    ]);

    expect(scores).toEqual(
      new Map([
        [0, 0.9],
        [4, 0.2],
      ]),
    );
  });
});
