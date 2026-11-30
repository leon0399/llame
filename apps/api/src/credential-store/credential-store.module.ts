import { Module } from '@nestjs/common';

import { CredentialKeyCheck } from './credential-key-check';
import { StoredCredentialRepository } from './stored-credential.repository';

@Module({
  providers: [StoredCredentialRepository, CredentialKeyCheck],
  exports: [StoredCredentialRepository],
})
export class CredentialStoreModule {}
