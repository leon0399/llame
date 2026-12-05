import { Module } from '@nestjs/common';

import { InstanceConfigService } from '../instance-config/instance-config.service';

import { CREDENTIAL_KEY_RING as KEY_RING_TOKEN } from './keys/credential-key-ring';
import { parseCredentialKeys } from './credential-keys';
import { CredentialResolver } from './credential-resolver';
import {
  CREDENTIAL_REFRESH_OPTIONS,
  DEFAULT_CREDENTIAL_REFRESH_OPTIONS,
} from './credential-refresh-options';
import { CredentialKeyCheck } from './keys/credential-key-check';
import { StoredCredentialRepository } from './storage/stored-credential.repository';
import { CREDENTIAL_REFERENCES } from './operations/credential-operations';

export const CREDENTIAL_KEY_RING = KEY_RING_TOKEN;

@Module({
  providers: [
    {
      provide: CREDENTIAL_REFERENCES,
      inject: [InstanceConfigService],
      useFactory: (config: InstanceConfigService) =>
        config.config.credentialReferences,
    },
    StoredCredentialRepository,
    CredentialKeyCheck,
    {
      provide: CREDENTIAL_KEY_RING,
      inject: [InstanceConfigService],
      useFactory: (config: InstanceConfigService) =>
        parseCredentialKeys(config.config.credentialStore.keys),
    },
    CredentialResolver,
    {
      provide: CREDENTIAL_REFRESH_OPTIONS,
      useValue: DEFAULT_CREDENTIAL_REFRESH_OPTIONS,
    },
  ],
  exports: [
    StoredCredentialRepository,
    CREDENTIAL_KEY_RING,
    CREDENTIAL_REFERENCES,
    CredentialResolver,
    CREDENTIAL_REFRESH_OPTIONS,
  ],
})
export class CredentialStoreModule {}
