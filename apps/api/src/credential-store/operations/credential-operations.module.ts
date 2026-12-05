import { Module } from '@nestjs/common';

import { CoreInfraModule } from '../../core-infra.module';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { CodexLoginService } from '../codex/codex-login';
import { CREDENTIAL_KEY_RING } from '../keys/credential-key-ring';
import { parseCredentialKeys } from '../credential-keys';
import { CredentialStoreModule } from '../credential-store.module';
import { StoredCredentialRepository } from '../storage/stored-credential.repository';
import {
  CREDENTIAL_REFERENCES,
  CredentialOperations,
} from './credential-operations';

@Module({
  imports: [CoreInfraModule, CredentialStoreModule],
  providers: [CredentialOperations, CodexLoginService],
})
export class CredentialCommandModule {}

@Module({
  imports: [CoreInfraModule],
  providers: [
    StoredCredentialRepository,
    {
      provide: CREDENTIAL_KEY_RING,
      inject: [InstanceConfigService],
      useFactory: (config: InstanceConfigService) =>
        parseCredentialKeys(config.config.credentialStore.keys),
    },
    {
      provide: CREDENTIAL_REFERENCES,
      inject: [InstanceConfigService],
      useFactory: (config: InstanceConfigService) =>
        config.config.credentialReferences,
    },
    CredentialOperations,
    CodexLoginService,
  ],
})
export class CredentialMaintenanceModule {}
