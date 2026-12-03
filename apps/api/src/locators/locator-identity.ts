import { parsePathScheme } from '@workspace/native-file-tools';

import { defineExtensionPoint } from '../features/extension-point';
import { contributionsTo } from '../features/registry';
import { MACHINE_LOCATOR_IDENTITY, MACHINE_SCHEME } from './machine-locator';
import { type LocatorIdentity } from './locator-spelling';

/**
 * Where features add locator grammars, one pure identity per scheme. The
 * grammar module owns the point: permissions, readers, grep, and prompt imports each derive
 * their scheme facts from what is contributed and keep their own policy. A
 * scheme nobody contributed is unknown, which every consumer fails closed on.
 */
export const LOCATOR_IDENTITY_POINT = defineExtensionPoint<LocatorIdentity>(
  'locator-identities',
  { validate: (identities) => void indexLocatorIdentities(identities) },
);

/** Every installed identity, in the order the features list them. */
export function locatorIdentities(): ReadonlyArray<LocatorIdentity> {
  return contributionsTo(LOCATOR_IDENTITY_POINT);
}

/** The `file:` alias has its own classifier, which runs before any scheme. */
const RESERVED_SCHEME = 'file';

let identityByScheme: ReadonlyMap<string, LocatorIdentity> | undefined;

/** The text with its scheme in lower case, as readers treat it: a scheme is case-insensitive. */
function withLowerScheme(text: string): string {
  const scheme = parsePathScheme(text);

  return scheme === undefined ? text : `${scheme.scheme}://${scheme.rest}`;
}

/**
 * The grammar with its canonical texts, `resource` and `literal`, carrying a
 * lower-case scheme whatever the grammar wrote. Permission rules match those
 * texts, so a rule for `artifact://x` also matches `ARTIFACT://x`.
 */
function foldingScheme(identity: LocatorIdentity): LocatorIdentity {
  return {
    ...identity,
    parse(value) {
      const parsed = identity.parse(value);

      return (
        parsed && {
          ...parsed,
          resource: withLowerScheme(parsed.resource),
          literal: withLowerScheme(parsed.literal),
        }
      );
    },
  };
}

/** The identity that owns a parsed, lower-cased scheme. Indexed on first use:
 * the features install at the process entry, after this module loads. Its
 * `parse` folds the scheme of the canonical texts to lower case. */
export function locatorIdentityOf(scheme: string): LocatorIdentity | undefined {
  identityByScheme ??= new Map(
    [...indexLocatorIdentities(locatorIdentities())].map(([name, identity]) => [
      name,
      foldingScheme(identity),
    ]),
  );

  return identityByScheme.get(scheme);
}

/** Index identities by scheme, refusing a duplicate, an upper-case, or the `file` scheme. */
export function indexLocatorIdentities(
  identities: ReadonlyArray<LocatorIdentity>,
): ReadonlyMap<string, LocatorIdentity> {
  const byScheme = new Map<string, LocatorIdentity>();

  for (const identity of identities) {
    for (const scheme of identity.schemes) {
      if (scheme !== scheme.toLowerCase() || scheme === RESERVED_SCHEME)
        throw new Error(`Locator scheme "${scheme}" cannot be registered.`);

      if (scheme === MACHINE_SCHEME && identity !== MACHINE_LOCATOR_IDENTITY)
        throw new Error('The machine scheme belongs to the Machine grammar.');

      if (byScheme.has(scheme))
        throw new Error(`Locator scheme "${scheme}" is registered twice.`);
      byScheme.set(scheme, identity);
    }
  }

  return byScheme;
}
