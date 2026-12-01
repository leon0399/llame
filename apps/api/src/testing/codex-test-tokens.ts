export type FakeJwtPayload = {
  readonly exp?: number;
  readonly email?: string;
  readonly jti?: string;
  readonly 'https://api.openai.com/auth'?: {
    readonly chatgpt_account_id?: string;
  };
};

export function fakeCodexJwt(payload: FakeJwtPayload): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`;
}

export function fakeExpiringAccessToken(expiresInSeconds: number): string {
  return fakeCodexJwt({
    exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
  });
}
