import { z } from 'zod';

import { CODEX_CLIENT_ID, type CodexOAuthEndpoint } from './codex-oauth';

export const CODEX_LOOPBACK_PORTS: ReadonlyArray<number> = [1455, 1457];
export const CODEX_CALLBACK_PATH = '/auth/callback';
export const CODEX_DEVICE_REDIRECT_PATH = '/deviceauth/callback';

const tokenAnswerSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  id_token: z.string().min(1),
});

const deviceCodeAnswerSchema = z.object({
  device_auth_id: z.string().min(1),
  user_code: z.string().min(1).optional(),
  usercode: z.string().min(1).optional(),
  interval: z.union([z.string(), z.number()]).optional(),
});

const devicePollAnswerSchema = z.object({
  authorization_code: z.string().min(1),
  code_verifier: z.string().min(1),
});

export function codexAuthorizeUrl(input: {
  readonly issuer: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeChallenge: string;
}): string {
  const params = new URLSearchParams([
    ['response_type', 'code'],
    ['client_id', CODEX_CLIENT_ID],
    ['redirect_uri', input.redirectUri],
    [
      'scope',
      'openid profile email offline_access api.connectors.read api.connectors.invoke',
    ],
    ['code_challenge', input.codeChallenge],
    ['code_challenge_method', 'S256'],
    ['id_token_add_organizations', 'true'],
    ['codex_cli_simplified_flow', 'true'],
    ['state', input.state],
    ['originator', 'llame'],
  ]);

  return `${input.issuer}/oauth/authorize?${params.toString()}`;
}

export type CodexLoginTokens = {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly idToken: string;
};

export class CodexLoginError extends Error {}

export async function exchangeCodexCode(
  endpoint: CodexOAuthEndpoint,
  input: {
    readonly code: string;
    readonly redirectUri: string;
    readonly codeVerifier: string;
  },
): Promise<CodexLoginTokens> {
  const response = await sendCodeExchange(endpoint, input);

  if (!response.ok) {
    throw new CodexLoginError(
      'the token endpoint refused the authorization code',
    );
  }

  return parseTokenAnswer(response);
}

async function sendCodeExchange(
  endpoint: CodexOAuthEndpoint,
  input: {
    readonly code: string;
    readonly redirectUri: string;
    readonly codeVerifier: string;
  },
): Promise<Response> {
  try {
    return await (endpoint.fetch ?? fetch)(`${endpoint.issuer}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: CODEX_CLIENT_ID,
        code: input.code,
        redirect_uri: input.redirectUri,
        code_verifier: input.codeVerifier,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(endpoint.timeoutMs ?? 45_000),
    });
  } catch {
    throw new CodexLoginError(
      'the token endpoint refused the authorization code',
    );
  }
}

async function parseTokenAnswer(response: Response): Promise<CodexLoginTokens> {
  try {
    const answer = tokenAnswerSchema.safeParse(await response.json());

    if (!answer.success) {
      throw new CodexLoginError('the token endpoint answer is incomplete');
    }

    return {
      accessToken: answer.data.access_token,
      refreshToken: answer.data.refresh_token,
      idToken: answer.data.id_token,
    };
  } catch (error) {
    if (error instanceof CodexLoginError) {
      throw error;
    }

    throw new CodexLoginError('the token endpoint answer is incomplete');
  }
}

export type CodexDeviceCode = {
  readonly deviceAuthId: string;
  readonly userCode: string;
  readonly intervalMs: number;
  readonly verificationUrl: string;
};

export class CodexDeviceLoginDisabledError extends Error {
  constructor() {
    super('device login is not enabled for this account');
  }
}

function deviceInterval(value: string | number | undefined): number {
  const seconds = value === undefined ? 5 : Number(value);

  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 5000;
}

export async function requestCodexDeviceCode(
  endpoint: CodexOAuthEndpoint,
): Promise<CodexDeviceCode> {
  const response = await sendDeviceCodeRequest(endpoint);

  if (response.status === 404) {
    throw new CodexDeviceLoginDisabledError();
  }

  if (!response.ok) {
    throw new CodexLoginError('the device code endpoint refused the request');
  }

  return parseDeviceCode(response, endpoint.issuer);
}

async function sendDeviceCodeRequest(
  endpoint: CodexOAuthEndpoint,
): Promise<Response> {
  try {
    return await (endpoint.fetch ?? fetch)(
      `${endpoint.issuer}/api/accounts/deviceauth/usercode`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: CODEX_CLIENT_ID }),
        redirect: 'error',
        signal: AbortSignal.timeout(endpoint.timeoutMs ?? 45_000),
      },
    );
  } catch {
    throw new CodexLoginError('the device code endpoint refused the request');
  }
}

async function parseDeviceCode(
  response: Response,
  issuer: string,
): Promise<CodexDeviceCode> {
  try {
    const answer = deviceCodeAnswerSchema.safeParse(await response.json());

    const userCode = answer.success
      ? (answer.data.user_code ?? answer.data.usercode)
      : undefined;

    if (!answer.success || userCode === undefined) {
      throw new CodexLoginError('the device code answer is incomplete');
    }

    return {
      deviceAuthId: answer.data.device_auth_id,
      userCode,
      intervalMs: deviceInterval(answer.data.interval),
      verificationUrl: `${issuer}/codex/device`,
    };
  } catch (error) {
    if (error instanceof CodexLoginError) {
      throw error;
    }

    throw new CodexLoginError('the device code answer is incomplete');
  }
}

export async function pollCodexDeviceCode(
  endpoint: CodexOAuthEndpoint,
  device: CodexDeviceCode,
  options: {
    readonly deadline: number;
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
  },
): Promise<{
  readonly authorizationCode: string;
  readonly codeVerifier: string;
}> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepFor;

  while (now() <= options.deadline) {
    const answer = await pollDevice(endpoint, device);

    if (now() > options.deadline) {
      throw new CodexLoginError('the device code expired');
    }

    if (answer !== null) {
      return answer;
    }

    await sleep(device.intervalMs);
  }

  throw new CodexLoginError('the device code expired');
}

async function sleepFor(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  await promise;
}

async function pollDevice(
  endpoint: CodexOAuthEndpoint,
  device: CodexDeviceCode,
): Promise<{
  readonly authorizationCode: string;
  readonly codeVerifier: string;
} | null> {
  const response = await sendDevicePoll(endpoint, device);

  if (response.status === 403 || response.status === 404) {
    return null;
  }

  if (!response.ok) {
    throw new CodexLoginError('the device code endpoint refused the request');
  }

  return parseDevicePoll(response);
}

async function sendDevicePoll(
  endpoint: CodexOAuthEndpoint,
  device: CodexDeviceCode,
): Promise<Response> {
  try {
    return await (endpoint.fetch ?? fetch)(
      `${endpoint.issuer}/api/accounts/deviceauth/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          device_auth_id: device.deviceAuthId,
          user_code: device.userCode,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(endpoint.timeoutMs ?? 45_000),
      },
    );
  } catch {
    throw new CodexLoginError('the device code endpoint refused the request');
  }
}

async function parseDevicePoll(response: Response): Promise<{
  readonly authorizationCode: string;
  readonly codeVerifier: string;
}> {
  try {
    const answer = devicePollAnswerSchema.safeParse(await response.json());

    if (!answer.success) {
      throw new CodexLoginError('the device code answer is incomplete');
    }

    return {
      authorizationCode: answer.data.authorization_code,
      codeVerifier: answer.data.code_verifier,
    };
  } catch (error) {
    if (error instanceof CodexLoginError) {
      throw error;
    }

    throw new CodexLoginError('the device code answer is incomplete');
  }
}

export async function revokeCodexRefreshToken(
  endpoint: CodexOAuthEndpoint,
  refreshToken: string,
): Promise<boolean> {
  try {
    const response = await (endpoint.fetch ?? fetch)(
      `${endpoint.issuer}/oauth/revoke`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: refreshToken,
          token_type_hint: 'refresh_token',
          client_id: CODEX_CLIENT_ID,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      },
    );

    return response.ok;
  } catch {
    return false;
  }
}
