import {
  ConflictException,
  Inject,
  Injectable,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import {
  SESSION_IDLE_TTL_MS,
  SESSION_TOUCH_DEBOUNCE_MS,
  SESSION_TTL_MS,
} from './constants';
import { LoginDto, RegisterDto } from './dto/auth.dto';
import {
  AuthTokenResponse,
  SessionResponse,
  SessionRevocationResponse,
  SessionsResponse,
} from './dto/auth.responses';
import { SessionTokenService } from './sessions/session-token.service';
import {
  type SessionRecord,
  SessionsRepository,
} from './sessions/sessions.repository';
import { PasswordService } from './passwords/password.service';
import type { User } from '../db/schema';
import { PublicUserResponse } from '../users/public-user.response';
import { toPublicUser, UsersService } from '../users/users.service';
import { pgErrorCode } from '../db/pg-error';

export type SessionMetadata = {
  userAgent?: string;
  ip?: string;
};

export type ValidatedSession = {
  userId: string;
  sessionId: string;
};

export type AuthUserDirectory = Pick<
  UsersService,
  'getUserByEmail' | 'getUserById' | 'createUser'
>;

export type AuthSessionStore = Pick<
  SessionsRepository,
  | 'create'
  | 'findActiveAndTouch'
  | 'deleteStaleByTokenHash'
  | 'deleteByIdForUser'
  | 'deleteCurrentForUser'
  | 'deleteOthersForUser'
  | 'deleteAllForUser'
  | 'listForUser'
  | 'findByIdForUser'
>;

export type AuthPasswordHasher = Pick<PasswordService, 'hash' | 'compare'>;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @Inject(UsersService)
    private readonly usersService: AuthUserDirectory,
    @Inject(SessionsRepository)
    private readonly sessionsRepository: AuthSessionStore,
    private readonly sessionTokenService: SessionTokenService,
    @Inject(PasswordService)
    private readonly passwordService: AuthPasswordHasher,
  ) {}

  async register(
    input: RegisterDto,
    metadata: SessionMetadata,
  ): Promise<AuthTokenResponse> {
    const email = normalizeEmail(input.email);
    const existing = await this.usersService.getUserByEmail(email);

    if (existing) {
      throw new ConflictException('User already exists');
    }

    const passwordHash = await this.passwordService.hash(input.password);
    let user: User;

    try {
      user = await this.usersService.createUser({
        email,
        name: input.name,
        password: passwordHash,
      });
    } catch (error) {
      // The existence check above is racy: two concurrent registrations for the same
      // email both pass it. The DB unique constraint on users.email is the real guard —
      // map its violation to 409 instead of leaking an unhandled 500.
      if (isUniqueViolation(error)) {
        throw new ConflictException('User already exists');
      }

      throw error;
    }

    return this.issueSession(user, metadata);
  }

  async login(
    input: LoginDto,
    metadata: SessionMetadata,
  ): Promise<AuthTokenResponse> {
    const email = normalizeEmail(input.email);
    const user = await this.usersService.getUserByEmail(email);

    if (!user?.password) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const passwordMatches = await this.passwordService.compare(
      input.password,
      user.password,
    );

    if (!passwordMatches) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return this.issueSession(user, metadata);
  }

  async validateToken(token: string): Promise<ValidatedSession | undefined> {
    if (!token.trim()) {
      return undefined;
    }

    // Atomic validate-and-touch (#68): validity is checked in the same
    // statement that stamps last_seen_at (or a read-only fast path within the
    // debounce window) — no SELECT→check→UPDATE TOCTOU, no hot-path write.
    const tokenHash = this.sessionTokenService.hashToken(token);

    const session = await this.sessionsRepository.findActiveAndTouch(
      tokenHash,
      {
        idleTtlMs: SESSION_IDLE_TTL_MS,
        touchDebounceMs: SESSION_TOUCH_DEBOUNCE_MS,
      },
    );

    if (!session?.userId?.trim()) {
      // Housekeeping, not authorization: an expired/idle row serves no one —
      // and a housekeeping failure must never turn into an auth 500 (the
      // hourly cleanup cron covers whatever this best-effort delete misses).
      try {
        await this.sessionsRepository.deleteStaleByTokenHash(
          tokenHash,
          SESSION_IDLE_TTL_MS,
        );
      } catch (error) {
        this.logger.warn(
          `Stale-session delete failed (cleanup cron will catch it): ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      return undefined;
    }

    return { userId: session.userId, sessionId: session.id };
  }

  async getCurrentUser(userId: string): Promise<PublicUserResponse> {
    const user = await this.usersService.getUserById(userId);

    if (!user) {
      throw new UnauthorizedException();
    }

    return toPublicUser(user);
  }

  async listSessions(
    userId: string,
    currentSessionId: string,
  ): Promise<SessionsResponse> {
    const sessionRows = await this.sessionsRepository.listForUser(
      userId,
      SESSION_IDLE_TTL_MS,
    );

    return {
      sessions: sessionRows.map((session) =>
        toSessionResponse(session, currentSessionId),
      ),
    };
  }

  async getCurrentSession(
    userId: string,
    currentSessionId: string,
  ): Promise<SessionResponse> {
    const current = await this.sessionsRepository.findByIdForUser(
      userId,
      currentSessionId,
      SESSION_IDLE_TTL_MS,
    );

    if (!current) {
      throw new UnauthorizedException();
    }

    return toSessionResponse(current, currentSessionId);
  }

  async revokeCurrentSession(
    userId: string,
    currentSessionId: string,
  ): Promise<number> {
    return this.sessionsRepository.deleteCurrentForUser(
      userId,
      currentSessionId,
    );
  }

  async revokeSession(
    userId: string,
    sessionId: string,
  ): Promise<SessionRevocationResponse> {
    return {
      revokedCount: await this.sessionsRepository.deleteByIdForUser(
        userId,
        sessionId,
      ),
    };
  }

  async revokeSessions(
    userId: string,
    currentSessionId: string,
    scope: 'others' | 'all' = 'others',
  ): Promise<SessionRevocationResponse> {
    const revokedCount =
      scope === 'all'
        ? await this.sessionsRepository.deleteAllForUser(userId)
        : await this.sessionsRepository.deleteOthersForUser(
            userId,
            currentSessionId,
          );

    return { revokedCount };
  }

  private async issueSession(
    user: User,
    metadata: SessionMetadata,
  ): Promise<AuthTokenResponse> {
    if (!user.id.trim()) {
      throw new UnauthorizedException('Tenant identity is required');
    }

    const token = this.sessionTokenService.generateToken();

    const session = await this.sessionsRepository.create({
      userId: user.id,
      tokenHash: this.sessionTokenService.hashToken(token),
      expires: new Date(Date.now() + SESSION_TTL_MS),
      userAgent: metadata.userAgent,
      ip: metadata.ip,
    });

    return {
      token,
      user: toPublicUser(user),
      session: toSessionResponse(session, session.id),
    };
  }
}

export function toSessionResponse(
  session: SessionRecord,
  currentSessionId: string,
): SessionResponse {
  return {
    id: session.id,
    userAgent: session.userAgent,
    ip: session.ip,
    createdAt: session.createdAt,
    lastSeenAt: session.lastSeenAt,
    expires: session.expires,
    current: session.id === currentSessionId,
  };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

// Postgres unique-violation SQLSTATE. Drizzle wraps the postgres.js error, so
// read the code through `pgErrorCode`, which also looks at `cause`.
function isUniqueViolation(error: unknown): boolean {
  return pgErrorCode(error) === '23505';
}
