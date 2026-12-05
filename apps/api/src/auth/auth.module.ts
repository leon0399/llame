import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { UsersModule } from '../users/users.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { PasswordService } from './passwords/password.service';
import { SessionAuthGuard } from './session-auth.guard';
import { SessionCleanupService } from './sessions/session-cleanup.service';
import { SessionTokenService } from './sessions/session-token.service';
import { SessionsRepository } from './sessions/sessions.repository';

@Module({
  imports: [UsersModule, QueueModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    PasswordService,
    SessionsRepository,
    SessionAuthGuard,
    SessionCleanupService,
    SessionTokenService,
  ],
  exports: [AuthService, SessionAuthGuard],
})
export class AuthModule {}
