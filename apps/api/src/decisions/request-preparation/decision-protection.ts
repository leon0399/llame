import { protectExactValue } from '../../instance-config/configured-credentials';
import type {
  SteadConfig,
  ProviderConfig,
} from '../../instance-config/stead-config';
import { headerCredentialNames } from '../../models/request-headers';
import { requestCredentialOf } from '../../credential-store/credential-request';
import type { CredentialResolver } from '../../credential-store/credential-resolver';
import { CredentialUnusableError } from '../../credential-store/credential-refresh-options';

export function rankProtectionProviders(
  config: SteadConfig,
): ReadonlyArray<ProviderConfig> {
  const providerIds = new Set([
    ...(config.decisionModels ?? []).map((entry) => entry.provider),
    ...(config.rerankModels ?? []).map((entry) => entry.provider),
  ]);

  return config.providers.filter((provider) => providerIds.has(provider.id));
}

export async function prepareRankProtection(
  config: SteadConfig,
  resolver: CredentialResolver | null,
  providers: ReadonlyArray<ProviderConfig>,
): Promise<void> {
  for (const provider of providers) {
    if ('key' in provider && provider.key !== null)
      protectExactValue(config, provider.key);

    if (resolver === null) continue;
    const credential = requestCredentialOf(provider);

    const names = new Set([
      ...(credential.kind === 'stored' ? [credential.name] : []),
      ...headerCredentialNames(provider.headers),
    ]);

    for (const name of names) {
      await protectResolvedCredential(config, resolver, name);
    }
  }
}

async function protectResolvedCredential(
  config: SteadConfig,
  resolver: CredentialResolver,
  name: string,
): Promise<void> {
  try {
    const resolved = await resolver.resolve(name, 'api-key');

    if (resolved.kind === 'api-key') protectExactValue(config, resolved.key);
  } catch (error) {
    if (!(error instanceof CredentialUnusableError)) throw error;
  }
}
