import type { ChatIdentity } from './model-client';

export type HeaderPart =
  | { readonly literal: string }
  | { readonly session: true }
  | { readonly credential: string };

export type RequestHeaderTemplates = Readonly<
  Record<string, ReadonlyArray<HeaderPart>>
>;

export type RenderedRequestHeaders = {
  readonly headers: Readonly<Record<string, string>>;
  readonly deferred: ReadonlyArray<{
    readonly name: string;
    readonly parts: ReadonlyArray<HeaderPart>;
  }>;
};

/** Header name to value, as sent on one request. */
export type RequestHeaders = Record<string, string>;

/**
 * The Chat identity as a session value (opencode-go-provider D4/D5): the Chat's
 * own id on the main lane, or a lane prefix for title and hosted-search
 * generation.
 */
export function renderSessionId(chat: ChatIdentity): string {
  switch (chat.lane) {
    case 'main':
      return chat.id;
    case 'title':
      return `title:${chat.id}`;
    case 'search':
      return `search:${chat.id}`;
    default: {
      const unsupported: never = chat.lane;
      throw new Error(`Unhandled Chat lane: ${String(unsupported)}`);
    }
  }
}

export function renderRequestHeaders(
  templates: RequestHeaderTemplates,
  sessionId: string | null,
): RenderedRequestHeaders {
  const headers: Record<string, string> = {};

  const deferred: Array<{
    name: string;
    parts: ReadonlyArray<HeaderPart>;
  }> = [];

  for (const [name, parts] of Object.entries(templates)) {
    if (parts.some((part) => 'credential' in part)) {
      deferred.push({ name, parts });
      continue;
    }

    const value = parts
      .map((part) => ('literal' in part ? part.literal : (sessionId ?? '')))
      .join('');

    if (value.length > 0) headers[name] = value;
  }

  return { headers, deferred };
}

export function headerCredentialNames(
  templates: RequestHeaderTemplates,
): ReadonlyArray<string> {
  return [
    ...new Set(
      Object.values(templates).flatMap((parts) =>
        parts.flatMap((part) =>
          'credential' in part ? [part.credential] : [],
        ),
      ),
    ),
  ];
}

export function mergeRequestHeaders(
  base: Readonly<RequestHeaders>,
  overrides: Readonly<Record<string, string>>,
): RequestHeaders {
  const overridden = new Set(
    Object.keys(overrides).map((name) => name.toLowerCase()),
  );

  return Object.fromEntries([
    ...Object.entries(base).filter(
      ([name]) => !overridden.has(name.toLowerCase()),
    ),
    ...Object.entries(overrides),
  ]);
}
