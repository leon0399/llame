import { Injectable, OnModuleInit } from '@nestjs/common';

import { InstanceConfigService } from '../instance-config/instance-config.service';

import { parseCredentialKeys, type CredentialKeyRing } from './credential-keys';
import { StoredCredentialRepository } from './stored-credential.repository';

export function assertKeysCoverStore(
  ids: ReadonlyArray<string>,
  ring: CredentialKeyRing,
): void {
  if (ids.length > 0 && ring.byId.size === 0) {
    throw new Error(
      'credentialStore.keys: required because the store holds Credentials',
    );
  }

  for (const id of ids) {
    if (!ring.byId.has(id)) {
      throw new Error(
        `stored Credential key id ${id} has no configured key in credentialStore.keys`,
      );
    }
  }
}

@Injectable()
export class CredentialKeyCheck implements OnModuleInit {
  constructor(
    private readonly instanceConfig: InstanceConfigService,
    private readonly repository: StoredCredentialRepository,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.instanceConfig.configPath === undefined) return;

    const ring = parseCredentialKeys(
      this.instanceConfig.config.credentialStore.keys,
    );

    const ids = await this.repository.distinctKeyIds();
    assertKeysCoverStore(ids, ring);
  }
}
