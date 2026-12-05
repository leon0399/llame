import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import { isString } from '@workspace/runtime-safety';
import type { InstanceConfigReader } from '../../instance-config/instance-config.service';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { CREDENTIAL_KEY_RING } from '../keys/credential-key-ring';
import type { CredentialKeyRing } from '../credential-keys';
import { StoredCredentialRepository } from '../storage/stored-credential.repository';
import type { CodexOAuthEndpoint, CodexTokenClaims } from './codex-oauth';
import { codexTokenClaims } from './codex-oauth';
import { protectStoredValue } from '../../instance-config/configured-credentials';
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
import { sealPayload } from '../storage/credential-cipher';
import { writeStoredCredential } from '../operations/write-stored-credential';

export type CodexLoginIo = {
  readonly out: (line: string) => void;
  readonly lines: AsyncIterable<string>;
  readonly closeLines?: () => void;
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

function protectLoginValues(
  config: InstanceConfigReader,
  answer: CodexLoginTokens,
  accountId: string,
): void {
  protectStoredValue(config.config, answer.accessToken);
  protectStoredValue(config.config, answer.refreshToken);
  protectStoredValue(config.config, answer.idToken);
  protectStoredValue(config.config, accountId);
}

function sealLoginPayload(input: {
  readonly ring: CredentialKeyRing;
  readonly id: string;
  readonly name: string;
  readonly answer: CodexLoginTokens;
  readonly claims: CodexTokenClaims;
  readonly accountId: string;
}) {
  return {
    ...sealPayload(
      input.ring,
      {
        id: input.id,
        ownerUserId: null,
        name: input.name,
        service: 'openai-codex',
        kind: 'oauth',
      },
      {
        accessToken: input.answer.accessToken,
        refreshToken: input.answer.refreshToken,
        idToken: input.answer.idToken,
        accountId: input.accountId,
      },
    ),
    expiresAt: input.claims.expiresAt,
    accountLabel: input.claims.accountLabel,
  };
}

function loginKindMismatch(
  name: string,
  current: { readonly service: string },
): CodexLoginError {
  const kind = current.service === 'openai-codex' ? 'openai-codex' : 'api-key';

  return new CodexLoginError(
    `${name} holds a ${kind} Credential; disconnect it first`,
  );
}

export const DEFAULT_ATTEMPT_MS = 600_000;
const DEVICE_ATTEMPT_MS = 15 * 60_000;
const ONBOARDING_SUFFIX = '.onboarding_entrypoint=life_sciences';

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
): string | null {
  let requestUrl: URL;

  try {
    requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
  } catch {
    respond(response, 400, 'Invalid authorization callback');

    return null;
  }

  if (request.method !== 'GET' || requestUrl.pathname !== CODEX_CALLBACK_PATH) {
    respond(response, 404, 'Not found');

    return null;
  }

  if (!constantStateMatch(requestUrl.searchParams.get('state'), state)) {
    respond(response, 400, 'Invalid authorization callback');

    return null;
  }

  if (requestUrl.searchParams.has('error')) {
    respond(response, 400, 'Authorization failed');
    throw new CodexLoginError('Codex authorization failed');
  }

  const code = requestUrl.searchParams.get('code');

  if (code === null || code === '') {
    respond(response, 400, 'Invalid authorization callback');

    return null;
  }

  respond(response, 200, 'Authorization received. Check the terminal.');

  return code;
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

type FinishLogin = (result: Error | string) => void;

function listenForCallback(
  server: Server,
  attempt: LoginAttempt,
  finish: FinishLogin,
): void {
  server.on('request', (request, response) => {
    try {
      const code = callbackFromRequest(request, response, attempt.state);

      if (code !== null) finish(code);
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

  const finish: FinishLogin = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(expiry);
    io.closeLines?.();

    if (result instanceof Error) reject(result);
    else if (attempt.now() - attempt.startedAt >= attempt.attemptMs)
      reject(new CodexLoginError('the login attempt expired'));
    else resolve(result);
  };

  const expiry = setTimeout(
    () => finish(new CodexLoginError('the login attempt expired')),
    Math.max(0, attempt.attemptMs - (attempt.now() - attempt.startedAt)),
  );

  listenForCallback(server, attempt, finish);
  void readPastedLines(io, attempt, finish);

  return promise;
}

async function readPastedLines(
  io: CodexLoginIo,
  attempt: LoginAttempt,
  finish: FinishLogin,
): Promise<void> {
  const expected = new URL(attempt.redirectUri);

  try {
    for await (const line of io.lines) {
      const callback = pastedCallback(line, expected, attempt.state);

      if (callback === null) {
        io.out('Refused pasted login address: it does not match this attempt.');
        continue;
      }

      finish(callback);

      return;
    }
  } catch (error) {
    finish(
      error instanceof Error
        ? error
        : new CodexLoginError('could not read login input'),
    );
  }
}

function pastedCallback(
  value: string,
  expected: URL,
  state: string,
): string | Error | null {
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

  if (parsed.searchParams.has('error'))
    return new CodexLoginError('Codex authorization failed');

  const code = parsed.searchParams.get('code');

  return code === null || code === '' ? null : code;
}

@Injectable()
export class CodexLoginService {
  constructor(
    @Inject(StoredCredentialRepository)
    private readonly repository: Pick<
      StoredCredentialRepository,
      'findInstallationByName' | 'insertInstallation' | 'replacePayload'
    >,
    @Inject(CREDENTIAL_KEY_RING)
    private readonly ring: CredentialKeyRing,
    @Inject(InstanceConfigService)
    private readonly config: InstanceConfigReader,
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

    const answer = await exchangeCodexCode(options.endpoint, authorization);

    const claims = codexTokenClaims(answer.accessToken, answer.idToken);

    return this.store(name, answer, claims);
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
    const now = options.now ?? Date.now;
    const startedAt = now();
    const attemptMs = options.attemptMs ?? DEFAULT_ATTEMPT_MS;
    const verifier = randomBytes(64).toString('base64url');

    const challenge = createHash('sha256')
      .update(verifier)
      .digest()
      .toString('base64url');

    const state = randomBytes(32).toString('base64url');

    const { server, port } = await bindLoopback(
      options.ports ?? CODEX_LOOPBACK_PORTS,
    );

    const redirectUri = `http://127.0.0.1:${port}${CODEX_CALLBACK_PATH}`;

    try {
      if (now() - startedAt >= attemptMs)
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
        now,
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
  ): Promise<{
    readonly version: number;
    readonly accountLabel: string | null;
  }> {
    if (claims.accountId === null)
      throw new CodexLoginError('the login answer has no ChatGPT account id');
    const { accountId } = claims;
    protectLoginValues(this.config, answer, accountId);

    const row = await writeStoredCredential({
      repository: this.repository,
      name,
      service: 'openai-codex',
      kind: 'oauth',
      seal: (id) =>
        sealLoginPayload({
          ring: this.ring,
          id,
          name,
          answer,
          claims,
          accountId,
        }),
      onKindMismatch: (current) => loginKindMismatch(name, current),
    });

    if (row !== undefined)
      return { version: row.version, accountLabel: row.accountLabel };

    throw new CodexLoginError('the login answer could not be stored');
  }
}
