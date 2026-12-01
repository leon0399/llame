import type { ProviderFailure } from './provider-failure/provider-failure';

export const MAX_SENDS = 11;

export type RetryClock = {
  now: () => number;
  random: () => number;
};

export function credentialRecoverable(
  failure: ProviderFailure,
  recovered: boolean,
  recover: (() => Promise<boolean>) | undefined,
): boolean {
  return (
    !recovered &&
    recover !== undefined &&
    failure.code === 'auth' &&
    failure.statusCode === 401
  );
}

/** Whether a request of this class is retried now, by the shipped rule. */
export function retryable(failure: ProviderFailure, now: number): boolean {
  if (failure.resetsAt !== undefined && failure.resetsAt - now > 60_000)
    return false;

  if (failure.code === 'quota_exhausted') return failure.resetsAt !== undefined;

  if (failure.code === 'rate_limited' && (failure.hintMs ?? 0) > 60_000)
    return false;

  return (
    failure.code === 'overloaded' ||
    failure.code === 'server_error' ||
    failure.code === 'unreachable' ||
    failure.code === 'rate_limited' ||
    failure.code === 'first_token_timeout' ||
    failure.code === 'stream_broken'
  );
}

export function retryDelay(
  failure: ProviderFailure,
  retry: number,
  clock: RetryClock,
): number {
  const jitter = Math.floor(
    clock.random() * Math.min(8000, 500 * 2 ** (retry - 1)),
  );

  const reset =
    failure.resetsAt === undefined
      ? 0
      : Math.max(0, failure.resetsAt - clock.now());

  const hint = (failure.hintMs ?? 0) <= 60_000 ? (failure.hintMs ?? 0) : 0;

  return Math.max(jitter, reset, hint);
}
