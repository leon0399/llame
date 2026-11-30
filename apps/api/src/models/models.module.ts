import { Module } from '@nestjs/common';

import { CredentialStoreModule } from '../credential-store/credential-store.module';
import { ModelsController } from './models.controller';
import { ModelsService } from './models.service';

@Module({
  imports: [CredentialStoreModule],
  controllers: [ModelsController],
  providers: [ModelsService],
  exports: [ModelsService],
})
export class ModelsModule {}
