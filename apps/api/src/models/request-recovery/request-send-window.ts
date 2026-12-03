import type { FailureClass } from '../provider-failure/provider-failure';
import { ProviderFailure } from '../provider-failure/provider-failure';

/** One send's abort and timer; cancellation also settles an uncooperative read. */
export class SendWindow {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;

  constructor(requestSignal: AbortSignal) {
    this.signal = AbortSignal.any([requestSignal, this.controller.signal]);
  }

  abort(reason?: unknown): void {
    this.controller.abort(reason);
  }

  async wait<T>(
    pending: PromiseLike<T>,
    milliseconds: number,
    code: FailureClass,
  ): Promise<T> {
    const expired = Promise.withResolvers<never>();
    const abort = () => expired.reject(this.signal.reason);
    this.signal.addEventListener('abort', abort, { once: true });

    let remaining = Math.max(0, milliseconds);
    let timer: ReturnType<typeof setTimeout> | undefined;

    const arm = () => {
      const interval = Math.min(remaining, 2_147_483_647);
      timer = setTimeout(() => {
        remaining -= interval;

        if (remaining > 0) arm();
        else
          this.abort(
            new ProviderFailure(
              code === 'first_token_timeout'
                ? 'The provider produced no content before its deadline.'
                : 'The provider stream stopped producing parts.',
              { code },
            ),
          );
      }, interval);
    };

    arm();

    try {
      this.signal.throwIfAborted();

      return await Promise.race([pending, expired.promise]);
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener('abort', abort);
    }
  }
}
