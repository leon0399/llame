import { InstanceConfigError } from '@workspace/config-interpolation';

import { headerCredentialNames } from '../../models/request-headers';
import type { ProviderConfig } from '../stead-config';
import type { CredentialKind } from '../../credential-store/credential-resolver';

type Reference = { readonly kind: CredentialKind; readonly path: string };

export function collectCredentialReferences(
  providers: ReadonlyArray<ProviderConfig>,
): ReadonlyMap<string, CredentialKind> {
  const references = new Map<string, Reference>();

  for (const provider of providers) {
    if ('credential' in provider && provider.credential !== null) {
      const kind =
        provider.type === 'openai-codex' ? 'openai-codex' : 'api-key';

      addReference(
        references,
        provider.credential,
        kind,
        `providers[${provider.id}].credential`,
      );
    }

    for (const name of headerCredentialNames(provider.headers)) {
      addReference(
        references,
        name,
        'api-key',
        `providers[${provider.id}].headers`,
      );
    }
  }

  const result = new Map<string, CredentialKind>();

  for (const [name, reference] of references) {
    result.set(name, reference.kind);
  }

  return result;
}

function addReference(
  references: Map<string, Reference>,
  name: string,
  kind: CredentialKind,
  path: string,
): void {
  const previous = references.get(name);

  if (previous !== undefined && previous.kind !== kind) {
    throw new InstanceConfigError(
      `${previous.path} and ${path}: Credential name has conflicting kinds`,
    );
  }

  if (previous === undefined) references.set(name, { kind, path });
}
