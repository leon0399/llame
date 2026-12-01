import { Module } from '@nestjs/common';

import { InstanceConfigService } from '../instance-config/instance-config.service';

import { CREDENTIAL_KEY_RING as KEY_RING_TOKEN } from './credential-key-ring';
import { parseCredentialKeys } from './credential-keys';
import { CredentialKeyCheck } from './credential-key-check';
import { StoredCredentialRepository } from './stored-credential.repository';

export const CREDENTIAL_KEY_RING = KEY_RING_TOKEN;

@Module({
  providers: [
    StoredCredentialRepository,
    CredentialKeyCheck,
    {
      provide: CREDENTIAL_KEY_RING,
      inject: [InstanceConfigService],
      useFactory: (config: InstanceConfigService) =>
        parseCredentialKeys(config.config.credentialStore.keys),
    },
  ],
  exports: [StoredCredentialRepository, CREDENTIAL_KEY_RING],
})
export class CredentialStoreModule {}
