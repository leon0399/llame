import { z } from 'zod';

export const CODEX_ISSUER = 'https://auth.openai.com';
export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

export type CodexOAuthEndpoint = {
  readonly issuer: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
};

export type CodexRefreshResult =
  | {
      readonly outcome: 'refreshed';
      readonly accessToken: string;
      readonly refreshToken: string | null;
      readonly idToken: string | null;
    }
  | {
      readonly outcome: 'permanent';
      readonly reason:
        | 'refresh_token_expired'
        | 'refresh_token_reused'
        | 'refresh_token_invalidated'
        | 'invalid_grant'
        | 'unauthorized';
    }
  | { readonly outcome: 'not_sent' }
  | { readonly outcome: 'unknown' };

export type CodexTokenClaims = {
  readonly expiresAt: Date;
  readonly accountId: string | null;
  readonly accountLabel: string | null;
};

export class CodexTokenError extends Error {}

const refreshAnswerSchema = z
  .object({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    id_token: z.string().min(1).optional(),
  })
  .passthrough();

const errorBodySchema = z
  .object({
    error: z.unknown().optional(),
    code: z.string().optional(),
  })
  .passthrough();

const causeSchema = z.object({
  code: z.string().optional(),
  cause: z.unknown().optional(),
  errors: z.array(z.unknown()).optional(),
});

const jwtPayloadSchema = z
  .object({ exp: z.number().finite().optional() })
  .passthrough();

const idPayloadSchema = z
  .object({
    email: z.unknown().optional(),
    'https://api.openai.com/auth': z.unknown().optional(),
  })
  .passthrough();

const accountClaimsSchema = z
  .object({ chatgpt_account_id: z.string().optional() })
  .passthrough();

const preSendCodes =
  /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|CERT_.*|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_CERT_ALTNAME_INVALID)$/;

function hasPreSendCause(error: unknown, depth = 0): boolean {
  if (depth >= 5) {
    return false;
  }

  const parsed = causeSchema.safeParse(error);

  if (!parsed.success) {
    return false;
  }

  if (parsed.data.errors !== undefined) {
    return (
      parsed.data.errors.length > 0 &&
      parsed.data.errors.every((cause) => hasPreSendCause(cause, depth + 1))
    );
  }

  if (parsed.data.code !== undefined)
    return preSendCodes.test(parsed.data.code);

  return (
    parsed.data.cause !== undefined &&
    hasPreSendCause(parsed.data.cause, depth + 1)
  );
}

export async function readBodyText(response: Response): Promise<string> {
  if (response.body === null) return '';

  const reader = response.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;

  while (size < 65_536) {
    const part = await reader.read();

    if (part.done) break;

    const chunk = part.value.subarray(0, 65_536 - size);
    chunks.push(chunk);
    size += chunk.byteLength;

    if (size === 65_536) {
      await reader.cancel();
      break;
    }
  }

  return new TextDecoder().decode(Buffer.concat(chunks));
}

function errorCode(body: string): string | null {
  let value: unknown;

  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }

  const parsed = errorBodySchema.safeParse(value);

  if (!parsed.success) {
    return null;
  }

  const message = z.string().safeParse(parsed.data.error);

  if (message.success) {
    return message.data;
  }

  const nestedCode = z
    .object({ code: z.string() })
    .safeParse(parsed.data.error);

  return nestedCode.success ? nestedCode.data.code : (parsed.data.code ?? null);
}

function permanentCode(
  code: string,
):
  | 'refresh_token_expired'
  | 'refresh_token_reused'
  | 'refresh_token_invalidated'
  | null {
  switch (code) {
    case 'refresh_token_expired':
    case 'refresh_token_reused':
    case 'refresh_token_invalidated':
      return code;
    default:
      return null;
  }
}

function permanentResult(
  status: number,
  code: string | null,
): CodexRefreshResult | null {
  const knownCode = code === null ? null : permanentCode(code);

  if (status === 401) {
    return { outcome: 'permanent', reason: knownCode ?? 'unauthorized' };
  }

  if (knownCode !== null) {
    return { outcome: 'permanent', reason: knownCode };
  }

  if (status === 400 && code === 'invalid_grant') {
    return { outcome: 'permanent', reason: 'invalid_grant' };
  }

  return null;
}

async function sendRefreshRequest(
  endpoint: CodexOAuthEndpoint,
  refreshToken: string,
): Promise<Response | { readonly outcome: 'not_sent' | 'unknown' }> {
  try {
    return await (endpoint.fetch ?? fetch)(`${endpoint.issuer}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: CODEX_CLIENT_ID,
        refresh_token: refreshToken,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(endpoint.timeoutMs ?? 45_000),
    });
  } catch (error) {
    return hasPreSendCause(error)
      ? { outcome: 'not_sent' }
      : { outcome: 'unknown' };
  }
}

async function readSuccessfulAnswer(
  response: Response,
): Promise<CodexRefreshResult> {
  try {
    const body = await readBodyText(response);
    const parsed = refreshAnswerSchema.safeParse(JSON.parse(body));

    if (!parsed.success) return { outcome: 'unknown' };

    return {
      outcome: 'refreshed',
      accessToken: parsed.data.access_token,
      refreshToken: parsed.data.refresh_token ?? null,
      idToken: parsed.data.id_token ?? null,
    };
  } catch {
    return { outcome: 'unknown' };
  }
}

export async function refreshCodexToken(
  endpoint: CodexOAuthEndpoint,
  refreshToken: string,
): Promise<CodexRefreshResult> {
  const response = await sendRefreshRequest(endpoint, refreshToken);

  if (!(response instanceof Response)) {
    return response;
  }

  if (response.ok) {
    return readSuccessfulAnswer(response);
  }

  try {
    const result = permanentResult(
      response.status,
      errorCode(await readBodyText(response)),
    );

    return result ?? { outcome: 'unknown' };
  } catch {
    return { outcome: 'unknown' };
  }
}

function jwtPayloadText(token: string): string | null {
  const parts = token.split('.');

  if (parts.length !== 3 || parts[1] === undefined) return null;

  return Buffer.from(parts[1], 'base64url').toString('utf8');
}

function codexIdClaims(
  token: string,
): Pick<CodexTokenClaims, 'accountId' | 'accountLabel'> {
  const text = jwtPayloadText(token);
  let claims = idPayloadSchema.safeParse(null);

  if (text !== null) {
    try {
      const payload: unknown = JSON.parse(text);
      claims = idPayloadSchema.safeParse(payload);
    } catch {
      claims = idPayloadSchema.safeParse(null);
    }
  }

  const account = claims.success
    ? accountClaimsSchema.safeParse(claims.data['https://api.openai.com/auth'])
    : null;

  const email = claims.success ? z.string().safeParse(claims.data.email) : null;

  return {
    accountId: account?.success
      ? (account.data.chatgpt_account_id ?? null)
      : null,
    accountLabel: email?.success ? email.data : null,
  };
}

export function codexTokenClaims(
  accessToken: string,
  idToken: string | null,
): CodexTokenClaims {
  const accessText = jwtPayloadText(accessToken);
  let accessClaims = jwtPayloadSchema.safeParse(null);

  if (accessText !== null) {
    try {
      const payload: unknown = JSON.parse(accessText);
      accessClaims = jwtPayloadSchema.safeParse(payload);
    } catch {
      accessClaims = jwtPayloadSchema.safeParse(null);
    }
  }

  if (!accessClaims.success || accessClaims.data.exp === undefined)
    throw new CodexTokenError('access token has no exp claim');

  const expiresAt = new Date(accessClaims.data.exp * 1000);

  if (!Number.isFinite(expiresAt.getTime()))
    throw new CodexTokenError('access token has no exp claim');

  if (idToken === null)
    return { expiresAt, accountId: null, accountLabel: null };

  return { expiresAt, ...codexIdClaims(idToken) };
}
