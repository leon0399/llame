import { pgErrorCode } from '../../db/pg-error';

/**
 * Retry a complete transaction only when Postgres guarantees that it aborted.
 * Re-running `work` opens a fresh transaction; connection failures are not
 * retried because their commit outcome can be ambiguous.
 */
export async function retryAbortedTransaction<T>(
  work: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const code = pgErrorCode(error);

      if (attempt >= 2 || (code !== '40P01' && code !== '40001')) {
        throw error;
      }
    }
  }
}
