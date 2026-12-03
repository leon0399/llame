import { CHAT_LOCATOR_IDENTITY } from '../chats/chat-locator';
import { JOB_LOCATOR_IDENTITY } from '../jobs/job-locator';
import { KNOWLEDGE_LOCATOR_IDENTITY } from '../knowledge/knowledge-locator';
import {
  MACHINE_LOCATOR_IDENTITY,
  MACHINE_SCHEME,
} from '../machines/machine-locator';
import { MEDIA_LOCATOR_IDENTITY } from '../media/media-locator';
import { PROJECT_LOCATOR_IDENTITY } from '../projects/project-locator';
import { SKILL_LOCATOR_IDENTITY } from '../skills/skill-locator';
import { SSH_LOCATOR_IDENTITY } from '../ssh/ssh-locator';
import { ARTIFACT_LOCATOR_IDENTITY } from './artifact-locator';
import { type LocatorIdentity } from './locator-spelling';
import { WEB_LOCATOR_IDENTITY } from './web-read/locator';

/**
 * Every locator grammar, one pure identity per scheme. The table imports only
 * the grammar files, so permissions, readers, grep, and prompt imports each
 * derive their scheme facts from it and keep their own policy.
 */
export const LOCATOR_IDENTITIES: ReadonlyArray<LocatorIdentity> = [
  MACHINE_LOCATOR_IDENTITY,
  KNOWLEDGE_LOCATOR_IDENTITY,
  SKILL_LOCATOR_IDENTITY,
  MEDIA_LOCATOR_IDENTITY,
  JOB_LOCATOR_IDENTITY,
  PROJECT_LOCATOR_IDENTITY,
  ARTIFACT_LOCATOR_IDENTITY,
  CHAT_LOCATOR_IDENTITY,
  SSH_LOCATOR_IDENTITY,
  WEB_LOCATOR_IDENTITY,
];

/** The `file:` alias has its own classifier, which runs before any scheme. */
const RESERVED_SCHEME = 'file';

const IDENTITY_BY_SCHEME: ReadonlyMap<string, LocatorIdentity> =
  indexLocatorIdentities(LOCATOR_IDENTITIES);

/** The identity that owns a parsed, lower-cased scheme. */
export function locatorIdentityOf(scheme: string): LocatorIdentity | undefined {
  return IDENTITY_BY_SCHEME.get(scheme);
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
