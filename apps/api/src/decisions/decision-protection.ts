import { protectExactValue } from '../instance-config/configured-credentials';
import type {
  LlameConfig,
  ProviderConfig,
} from '../instance-config/llame-config';
import { requestCredentialOf } from '../credential-store/credential-request';
import type { CredentialResolver } from '../credential-store/credential-resolver';

export function rankProtectionProviders(
  config: LlameConfig,
): ReadonlyArray<ProviderConfig> {
  const providerIds = new Set([
    ...(config.decisionModels ?? []).map((entry) => entry.provider),
    ...(config.rerankModels ?? []).map((entry) => entry.provider),
  ]);

  return config.providers.filter((provider) => providerIds.has(provider.id));
}

export async function prepareRankProtection(
  config: LlameConfig,
  resolver: CredentialResolver | null,
  providers: ReadonlyArray<ProviderConfig>,
): Promise<void> {
  for (const provider of providers) {
    if (provider.key !== null) protectExactValue(config, provider.key);
    const credential = requestCredentialOf(provider);

    if (credential.kind !== 'stored' || resolver === null) continue;
    const resolved = await resolver.resolve(credential.name, 'api-key');

    if (resolved.kind === 'api-key') protectExactValue(config, resolved.key);
  }
}
