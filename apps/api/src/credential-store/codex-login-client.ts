import { setTimeout as timerSleep } from 'node:timers/promises';
import { z } from 'zod';

import {
  CODEX_CLIENT_ID,
  readBodyText,
  type CodexOAuthEndpoint,
} from './codex-oauth';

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
  interval: z.preprocess((value) => {
    const interval = Number(value);

    return interval > 0 ? interval : undefined;
  }, z.number().positive().default(5)),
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
  return postCodex(endpoint, {
    path: '/oauth/token',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CODEX_CLIENT_ID,
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    }),
    refusal: 'the token endpoint refused the authorization code',
    contentType: 'application/x-www-form-urlencoded',
  });
}

type CodexPost = {
  readonly path: string;
  readonly body: URLSearchParams | string;
  readonly refusal: string;
  readonly contentType?: string;
  readonly timeoutMs?: number;
};

async function postCodex(
  endpoint: CodexOAuthEndpoint,
  request: CodexPost,
): Promise<Response> {
  try {
    return await (endpoint.fetch ?? fetch)(
      `${endpoint.issuer}${request.path}`,
      {
        method: 'POST',
        headers: {
          'content-type': request.contentType ?? 'application/json',
        },
        body: request.body,
        redirect: 'error',
        signal: AbortSignal.timeout(
          request.timeoutMs ?? endpoint.timeoutMs ?? 45_000,
        ),
      },
    );
  } catch {
    throw new CodexLoginError(request.refusal);
  }
}

async function parseAnswer<T>(
  response: Response,
  schema: z.ZodType<T>,
  refusal: string,
): Promise<T> {
  let value: unknown;

  try {
    value = JSON.parse(await readBodyText(response));
  } catch {
    throw new CodexLoginError(refusal);
  }

  const answer = schema.safeParse(value);

  if (!answer.success) throw new CodexLoginError(refusal);

  return answer.data;
}

async function parseTokenAnswer(response: Response): Promise<CodexLoginTokens> {
  const answer = await parseAnswer(
    response,
    tokenAnswerSchema,
    'the token endpoint answer is incomplete',
  );

  return {
    accessToken: answer.access_token,
    refreshToken: answer.refresh_token,
    idToken: answer.id_token,
  };
}

export type CodexDeviceCode = {
  readonly deviceAuthId: string;
  readonly userCode: string;
  readonly intervalMs: number;
  readonly verificationUrl: string;
};

export class CodexDeviceLoginDisabledError extends CodexLoginError {
  constructor() {
    super('device login is not enabled for this account');
  }
}

async function sendDeviceCodeRequest(
  endpoint: CodexOAuthEndpoint,
): Promise<Response> {
  return postCodex(endpoint, {
    path: '/api/accounts/deviceauth/usercode',
    body: JSON.stringify({ client_id: CODEX_CLIENT_ID }),
    refusal: 'the device code endpoint refused the request',
  });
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

async function parseDeviceCode(
  response: Response,
  issuer: string,
): Promise<CodexDeviceCode> {
  const answer = await parseAnswer(
    response,
    deviceCodeAnswerSchema,
    'the device code answer is incomplete',
  );

  const userCode = answer.user_code ?? answer.usercode;

  if (userCode === undefined)
    throw new CodexLoginError('the device code answer is incomplete');

  return {
    deviceAuthId: answer.device_auth_id,
    userCode,
    intervalMs: answer.interval * 1000,
    verificationUrl: `${issuer}/codex/device`,
  };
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
  const pause = options.sleep ?? timerSleep;

  while (now() < options.deadline) {
    const remaining = options.deadline - now();
    let answer: DevicePollAnswer | null;

    try {
      answer = await pollDevice(endpoint, device, remaining);
    } catch (error) {
      if (now() >= options.deadline)
        throw new CodexLoginError('the device code expired');

      throw error;
    }

    if (now() >= options.deadline)
      throw new CodexLoginError('the device code expired');

    if (answer !== null) return answer;

    await pause(Math.min(device.intervalMs, options.deadline - now()));
  }

  throw new CodexLoginError('the device code expired');
}

type DevicePollAnswer = {
  readonly authorizationCode: string;
  readonly codeVerifier: string;
};

async function pollDevice(
  endpoint: CodexOAuthEndpoint,
  device: CodexDeviceCode,
  timeoutMs: number,
): Promise<DevicePollAnswer | null> {
  const response = await sendDevicePoll(endpoint, device, timeoutMs);

  if (response.status === 403 || response.status === 404) return null;

  if (!response.ok)
    throw new CodexLoginError('the device code endpoint refused the request');

  return parseDevicePoll(response);
}

async function sendDevicePoll(
  endpoint: CodexOAuthEndpoint,
  device: CodexDeviceCode,
  timeoutMs: number,
): Promise<Response> {
  return postCodex(endpoint, {
    path: '/api/accounts/deviceauth/token',
    body: JSON.stringify({
      device_auth_id: device.deviceAuthId,
      user_code: device.userCode,
    }),
    refusal: 'the device code endpoint refused the request',
    timeoutMs,
  });
}

async function parseDevicePoll(response: Response): Promise<{
  readonly authorizationCode: string;
  readonly codeVerifier: string;
}> {
  const answer = await parseAnswer(
    response,
    devicePollAnswerSchema,
    'the device code answer is incomplete',
  );

  return {
    authorizationCode: answer.authorization_code,
    codeVerifier: answer.code_verifier,
  };
}

export async function revokeCodexRefreshToken(
  endpoint: CodexOAuthEndpoint,
  refreshToken: string,
): Promise<boolean> {
  try {
    const response = await postCodex(endpoint, {
      path: '/oauth/revoke',
      body: JSON.stringify({
        token: refreshToken,
        token_type_hint: 'refresh_token',
        client_id: CODEX_CLIENT_ID,
      }),
      refusal: 'the token endpoint refused revocation',
      timeoutMs: 10_000,
    });

    return response.ok;
  } catch {
    return false;
  }
}
