import { describe, expect, it } from 'vitest';

import {
  headerCredentialNames,
  renderRequestHeaders,
  renderSessionId,
} from './request-headers';

describe('request headers', () => {
  it('renders session values and defers credential values', () => {
    const rendered = renderRequestHeaders(
      {
        'X-Session-Id': [{ literal: '' }, { session: true }],
        Authorization: [
          { literal: 'Bearer ' },
          { credential: 'provider-token' },
        ],
        'X-Empty': [{ literal: '' }],
      },
      'title:chat-1',
    );

    expect(rendered.headers).toEqual({ 'X-Session-Id': 'title:chat-1' });
    expect(rendered.deferred).toEqual([
      {
        name: 'Authorization',
        parts: [{ literal: 'Bearer ' }, { credential: 'provider-token' }],
      },
    ]);
    expect(
      headerCredentialNames({
        Authorization: [{ credential: 'provider-token' }],
      }),
    ).toEqual(['provider-token']);
  });

  it('preserves the Chat lane identity values', () => {
    expect(renderSessionId({ id: 'chat-1', lane: 'main' })).toBe('chat-1');
    expect(renderSessionId({ id: 'chat-1', lane: 'title' })).toBe(
      'title:chat-1',
    );
    expect(renderSessionId({ id: 'chat-1', lane: 'search' })).toBe(
      'search:chat-1',
    );
  });
});
