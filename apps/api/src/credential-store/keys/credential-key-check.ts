import { Inject, Injectable, OnModuleInit } from '@nestjs/common';

import { InstanceConfigService } from '../../instance-config/instance-config.service';

import { CREDENTIAL_KEY_RING } from './credential-key-ring';
import type { CredentialKeyRing } from '../credential-keys';
import { StoredCredentialRepository } from '../storage/stored-credential.repository';

export class CredentialKeyCheckError extends Error {}

type KeyUse = { readonly keyId: string; readonly name: string | null };

export function assertKeysCoverStore(
  uses: ReadonlyArray<KeyUse>,
  ring: CredentialKeyRing,
): void {
  if (uses.length > 0 && ring.byId.size === 0) {
    throw new CredentialKeyCheckError(
      'credentialStore.keys: required because the store holds Credentials',
    );
  }

  const namesByKeyId = new Map<string, Array<string>>();

  for (const { keyId, name } of uses) {
    const names = namesByKeyId.get(keyId) ?? [];
    names.push(name ?? '(unnamed)');
    namesByKeyId.set(keyId, names);
  }

  for (const [keyId, names] of namesByKeyId) {
    if (!ring.byId.has(keyId)) {
      throw new CredentialKeyCheckError(
        `stored Credential key id ${keyId} used by rows ${names.join(', ')} has no configured key in credentialStore.keys`,
      );
    }
  }
}

@Injectable()
export class CredentialKeyCheck implements OnModuleInit {
  constructor(
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigService,
    @Inject(StoredCredentialRepository)
    private readonly repository: StoredCredentialRepository,
    @Inject(CREDENTIAL_KEY_RING)
    private readonly ring: CredentialKeyRing,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.instanceConfig.configFileFound !== true) return;

    const uses = await this.repository.keyIdsInUse();
    assertKeysCoverStore(uses, this.ring);
  }
}
