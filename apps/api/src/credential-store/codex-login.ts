import { Inject, Injectable } from '@nestjs/common';
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import { isString } from '@workspace/runtime-safety';
import { InstanceConfigService } from '../instance-config/instance-config.service';
import { protectStoredValue } from '../instance-config/configured-credentials';
import { CREDENTIAL_KEY_RING } from './credential-key-ring';
import type { CredentialKeyRing } from './credential-keys';
import { sealPayload } from './credential-cipher';
import { StoredCredentialRepository } from './stored-credential.repository';
import type { CodexOAuthEndpoint, CodexTokenClaims } from './codex-oauth';
import { codexTokenClaims } from './codex-oauth';
import {
  CODEX_CALLBACK_PATH,
  CODEX_DEVICE_REDIRECT_PATH,
  CODEX_LOOPBACK_PORTS,
  codexAuthorizeUrl,
  exchangeCodexCode,
  pollCodexDeviceCode,
  requestCodexDeviceCode,
  CodexLoginError,
} from './codex-login-client';
import type { CodexLoginTokens } from './codex-login-client';

export type CodexLoginIo = {
  readonly out: (line: string) => void;
  readonly lines: AsyncIterable<string>;
};

export type CodexLoginOptions = {
  readonly endpoint: CodexOAuthEndpoint;
  readonly device: boolean;
  readonly ports?: ReadonlyArray<number>;
  readonly attemptMs?: number;
  readonly now?: () => number;
};

type Authorization = {
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
};

type CallbackResult = { readonly code: string };

function protectLoginValues(
  config: InstanceConfigService,
  answer: CodexLoginTokens,
  accountId: string,
): void {
  protectStoredValue(config.config, answer.accessToken);
  protectStoredValue(config.config, answer.refreshToken);
  protectStoredValue(config.config, answer.idToken);
  protectStoredValue(config.config, accountId);
}

const stopNoop = () => {};
const DEFAULT_ATTEMPT_MS = 600_000;
const DEVICE_ATTEMPT_MS = 15 * 60_000;
const ONBOARDING_SUFFIX = '.onboarding_entrypoint=life_sciences';

function base64url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

function constantStateMatch(actual: string | null, expected: string): boolean {
  if (actual === null) return false;

  const left = Buffer.from(stripOnboardingSuffix(actual));
  const right = Buffer.from(stripOnboardingSuffix(expected));

  return left.length === right.length && timingSafeEqual(left, right);
}

function stripOnboardingSuffix(value: string): string {
  return value.endsWith(ONBOARDING_SUFFIX)
    ? value.slice(0, -ONBOARDING_SUFFIX.length)
    : value;
}

function respond(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  response.end(text);
}

function callbackFromRequest(
  request: IncomingMessage,
  response: ServerResponse,
  state: string,
): CallbackResult | null {
  const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');

  if (request.method !== 'GET' || requestUrl.pathname !== CODEX_CALLBACK_PATH) {
    respond(response, 404, 'Not found');

    return null;
  }

  if (requestUrl.searchParams.has('error')) {
    respond(response, 400, 'Authorization failed');
    throw new CodexLoginError('Codex authorization failed');
  }

  const code = requestUrl.searchParams.get('code');
  const receivedState = requestUrl.searchParams.get('state');

  if (
    !constantStateMatch(receivedState, state) ||
    code === null ||
    code === ''
  ) {
    respond(response, 400, 'Invalid authorization callback');

    return null;
  }

  respond(response, 200, 'Login complete. You may close this window.');

  return { code };
}

async function bindLoopback(
  ports: ReadonlyArray<number>,
): Promise<{ server: Server; port: number }> {
  for (const port of ports) {
    const server = createServer();

    const bound = await new Promise<number | null>((resolve, reject) => {
      server.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') resolve(null);
        else reject(error);
      });
      server.listen(port, '127.0.0.1', () => {
        const address = server.address();

        if (address === null || isString(address)) {
          reject(new CodexLoginError('could not bind the login callback'));

          return;
        }

        resolve(address.port);
      });
    }).catch((error: unknown) => {
      server.close();
      throw error;
    });

    if (bound !== null) return { server, port: bound };
    server.close();
  }

  throw new CodexLoginError('no loopback callback port is available');
}

type LoginAttempt = {
  readonly redirectUri: string;
  readonly state: string;
  readonly startedAt: number;
  readonly attemptMs: number;
  readonly now: () => number;
};

type FinishLogin = (error: Error | null, code?: string) => void;

function listenForCallback(
  server: Server,
  attempt: LoginAttempt,
  finish: FinishLogin,
): void {
  server.on('request', (request, response) => {
    try {
      const result = callbackFromRequest(request, response, attempt.state);

      if (result !== null) {
        if (attempt.now() - attempt.startedAt >= attempt.attemptMs)
          finish(new CodexLoginError('the login attempt expired'));
        else finish(null, result.code);
      }
    } catch (error) {
      finish(
        error instanceof Error
          ? error
          : new CodexLoginError('Codex authorization failed'),
      );
    }
  });
}

async function awaitCallback(
  server: Server,
  io: CodexLoginIo,
  attempt: LoginAttempt,
): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let settled = false;
  let stopLines = stopNoop;

  const finish: FinishLogin = (error, code) => {
    if (settled) return;
    settled = true;
    clearTimeout(expiry);
    stopLines();

    if (error !== null) reject(error);
    else if (code !== undefined) resolve(code);
    else reject(new CodexLoginError('invalid login completion'));
  };

  const expiry = setTimeout(
    () => finish(new CodexLoginError('the login attempt expired')),
    Math.max(0, attempt.attemptMs - (attempt.now() - attempt.startedAt)),
  );

  listenForCallback(server, attempt, finish);
  void readPastedLines(io, attempt, finish, (stop) => {
    stopLines = stop;
  });

  return promise;
}

async function readPastedLines(
  io: CodexLoginIo,
  attempt: LoginAttempt,
  finish: FinishLogin,
  setStop: (stop: () => void) => void,
): Promise<void> {
  const expected = new URL(attempt.redirectUri);
  const iterator = io.lines[Symbol.asyncIterator]();
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    void iterator.return?.();
  };

  setStop(stop);

  try {
    while (!stopped) {
      const next = await iterator.next();

      if (next.done) return;
      const code = pastedCallback(next.value, expected, attempt.state);

      if (code === null) {
        io.out('Refused pasted login address: it does not match this attempt.');
        continue;
      }

      if (attempt.now() - attempt.startedAt >= attempt.attemptMs)
        finish(new CodexLoginError('the login attempt expired'));
      else finish(null, code);

      return;
    }
  } catch (error) {
    finish(
      error instanceof Error
        ? error
        : new CodexLoginError('could not read login input'),
    );
  } finally {
    stop();
  }
}

function pastedCallback(
  value: string,
  expected: URL,
  state: string,
): string | null {
  let parsed: URL;

  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  if (
    parsed.hostname !== '127.0.0.1' ||
    parsed.port !== expected.port ||
    parsed.pathname !== CODEX_CALLBACK_PATH ||
    !constantStateMatch(parsed.searchParams.get('state'), state)
  )
    return null;

  const code = parsed.searchParams.get('code');

  return code === null || code === '' ? null : code;
}

async function writeLoginPayload(
  repository: StoredCredentialRepository,
  existing: { readonly id: string; readonly version: number } | undefined,
  name: string,
  payload: {
    readonly id: string;
    readonly keyId: string;
    readonly payloadFormat: number;
    readonly payload: Buffer;
    readonly expiresAt: Date;
    readonly accountLabel: string | null;
  },
): Promise<
  { readonly version: number; readonly accountLabel: string | null } | undefined
> {
  const { id, ...sealedPayload } = payload;

  if (existing === undefined) {
    const inserted = await repository.insertInstallation({
      id,
      name,
      service: 'openai-codex',
      kind: 'oauth',
      ...sealedPayload,
    });

    return { version: inserted.version, accountLabel: inserted.accountLabel };
  }

  const replaced = await repository.replacePayload({
    id: existing.id,
    expectedVersion: existing.version,
    ...sealedPayload,
  });

  return replaced === undefined
    ? undefined
    : { version: replaced.version, accountLabel: replaced.accountLabel };
}

function sealLoginPayload(
  ring: CredentialKeyRing,
  target: { readonly id: string; readonly name: string },
  answer: CodexLoginTokens,
  accountId: string,
) {
  const binding = {
    ...target,
    ownerUserId: null,
    service: 'openai-codex' as const,
    kind: 'oauth' as const,
  };

  return {
    id: target.id,
    ...sealPayload(ring, binding, {
      accessToken: answer.accessToken,
      refreshToken: answer.refreshToken,
      idToken: answer.idToken,
      accountId,
    }),
  };
}

@Injectable()
export class CodexLoginService {
  constructor(
    @Inject(StoredCredentialRepository)
    private readonly repository: StoredCredentialRepository,
    @Inject(CREDENTIAL_KEY_RING)
    private readonly ring: CredentialKeyRing,
    @Inject(InstanceConfigService)
    private readonly config: InstanceConfigService,
  ) {}

  async login(
    name: string,
    io: CodexLoginIo,
    options: CodexLoginOptions,
  ): Promise<{
    readonly version: number;
    readonly accountLabel: string | null;
  }> {
    if (this.ring.primary === null)
      throw new CodexLoginError('credentialStore.keys is necessary');

    const authorization = options.device
      ? await this.deviceAuthorization(io, options)
      : await this.loopbackAuthorization(io, options);

    const answer = await exchangeCodexCode(options.endpoint, {
      code: authorization.code,
      redirectUri: authorization.redirectUri,
      codeVerifier: authorization.codeVerifier,
    });

    const claims = codexTokenClaims(answer.accessToken, answer.idToken);

    if (claims.accountId === null)
      throw new CodexLoginError('the login answer has no ChatGPT account id');

    return this.store(name, answer, claims, claims.accountId);
  }

  private async deviceAuthorization(
    io: CodexLoginIo,
    options: CodexLoginOptions,
  ): Promise<Authorization> {
    const device = await requestCodexDeviceCode(options.endpoint);
    io.out(`Enter code ${device.userCode} at ${device.verificationUrl}`);
    const now = options.now ?? Date.now;

    const result = await pollCodexDeviceCode(options.endpoint, device, {
      deadline: now() + DEVICE_ATTEMPT_MS,
      now,
    });

    return {
      code: result.authorizationCode,
      codeVerifier: result.codeVerifier,
      redirectUri: `${options.endpoint.issuer}${CODEX_DEVICE_REDIRECT_PATH}`,
    };
  }

  private async loopbackAuthorization(
    io: CodexLoginIo,
    options: CodexLoginOptions,
  ): Promise<Authorization> {
    const startedAt = (options.now ?? Date.now)();
    const attemptMs = options.attemptMs ?? DEFAULT_ATTEMPT_MS;
    const verifier = base64url(randomBytes(64));
    const challenge = base64url(createHash('sha256').update(verifier).digest());
    const state = base64url(randomBytes(32));

    const { server, port } = await bindLoopback(
      options.ports ?? CODEX_LOOPBACK_PORTS,
    );

    const redirectUri = `http://127.0.0.1:${port}${CODEX_CALLBACK_PATH}`;

    try {
      if ((options.now ?? Date.now)() - startedAt >= attemptMs)
        throw new CodexLoginError('the login attempt expired');
      io.out(
        codexAuthorizeUrl({
          issuer: options.endpoint.issuer,
          redirectUri,
          state,
          codeChallenge: challenge,
        }),
      );

      const code = await awaitCallback(server, io, {
        redirectUri,
        state,
        startedAt,
        attemptMs,
        now: options.now ?? Date.now,
      });

      return { code, redirectUri, codeVerifier: verifier };
    } finally {
      server.close();
    }
  }

  private async store(
    name: string,
    answer: CodexLoginTokens,
    claims: CodexTokenClaims,
    accountId: string,
  ): Promise<{
    readonly version: number;
    readonly accountLabel: string | null;
  }> {
    protectLoginValues(this.config, answer, accountId);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = await this.repository.findInstallationByName(name);
      const id = existing?.id ?? randomUUID();

      const payload = sealLoginPayload(
        this.ring,
        { id, name },
        answer,
        accountId,
      );

      const persisted = await writeLoginPayload(
        this.repository,
        existing,
        name,
        {
          ...payload,
          expiresAt: claims.expiresAt,
          accountLabel: claims.accountLabel,
        },
      );

      if (persisted !== undefined) return persisted;
    }

    throw new CodexLoginError('the login answer could not be stored');
  }
}
