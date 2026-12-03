import { defineExtensionPoint } from '../features/extension-point';
import { contributionsTo } from '../features/registry';
import { LOCATOR_IDENTITY_POINT } from '../locators/locator-identity';
import { type LocatorIdentity } from '../locators/locator-spelling';
import { type ToolContext, type ToolResult } from './types';

/** The operation and path a native file tool call carries to a reader. */
export type NativeCall =
  | { operation: 'read'; input: { path: string } }
  | {
      operation: 'edit';
      input: { path: string; oldText: string; newText: string };
    }
  | {
      operation: 'write';
      input: { path: string; content: string; replace?: boolean };
    };

export type LocatorRead = (
  context: ToolContext,
  call: NativeCall,
  rest: string,
) => Promise<ToolResult>;

/** One grammar's reader: it dispatches every scheme its identity owns. */
export type LocatorReader = {
  readonly identity: LocatorIdentity;
  readonly read: LocatorRead;
};

/**
 * Where features add the readers native file tools dispatch, one per grammar.
 * `read` owns the point, beside {@link LOCATOR_IDENTITY_POINT}: a reader names
 * the identity of its grammar, and install refuses a reader whose identity no
 * feature contributed and a scheme with two readers. A scheme with no reader is
 * not dispatched, and an unknown scheme fails closed.
 */
export const LOCATOR_READER_POINT = defineExtensionPoint<LocatorReader>(
  'locator-readers',
  {
    validate: (readers) =>
      void indexLocatorReaders(readers, LOCATOR_IDENTITY_POINT.staged()),
  },
);

let indexedReaders: ReadonlyMap<string, LocatorReader> | undefined;

/** The reader that owns a parsed, lower-cased scheme. Indexed on first use:
 * the features install at the process entry, after this module loads. */
export function readerByScheme(): ReadonlyMap<string, LocatorReader> {
  indexedReaders ??= indexLocatorReaders(
    contributionsTo(LOCATOR_READER_POINT),
    contributionsTo(LOCATOR_IDENTITY_POINT),
  );

  return indexedReaders;
}

/** Index readers by scheme, refusing an unregistered identity or a second reader. */
function indexLocatorReaders(
  readers: ReadonlyArray<LocatorReader>,
  identities: ReadonlyArray<LocatorIdentity>,
): ReadonlyMap<string, LocatorReader> {
  const byScheme = new Map<string, LocatorReader>();

  for (const reader of readers) {
    if (!identities.includes(reader.identity))
      throw new Error(
        `A locator reader names the unregistered scheme "${reader.identity.schemes[0]}".`,
      );

    for (const scheme of reader.identity.schemes) {
      if (byScheme.has(scheme))
        throw new Error(`Locator scheme "${scheme}" has two readers.`);
      byScheme.set(scheme, reader);
    }
  }

  return byScheme;
}

export function unknownSchemeResult(): ToolResult {
  return {
    status: 'error',
    type: 'invalid_path',
    message: 'This path scheme is not available.',
  };
}
