/**
 * AbortSignal.abort(reason) tag for the worker's own in-process wall-clock
 * timeout (design D7 mechanism 1). Both a timeout and a user-requested cancel
 * (RunAbortRegistry.abort(), no reason) share the same AbortController/signal
 * plumbing — this is how classifyAbortedRun tells them apart so only a
 * timeout is recorded as run.expired, never run.cancelled.
 */
export const RUN_TIMEOUT_ABORT_REASON = 'run-timeout';

/**
 * AbortSignal.abort(reason) tag for the worker's execution ceiling — the
 * substrate bound a run reaches when no budget is configured. It settles as
 * `expired` exactly like a budget overrun, but its message names the ceiling,
 * never a budget the operator did not configure.
 */
export const RUN_CEILING_ABORT_REASON = 'run-ceiling';
export const NATIVE_MUTATION_ABORT_REASON = 'native-mutation-unknown';

/**
 * The terminal message for an expired run, chosen from the abort REASON
 * rather than the status: both reasons settle as run.expired, but only a
 * configured budget may be named in the message.
 */
export function expiredRunMessage(signal: AbortSignal | undefined): string {
  return signal?.reason === RUN_CEILING_ABORT_REASON
    ? 'Run reached the 23 h 55 m execution ceiling.'
    : 'Run timed out: exceeded its wall-clock budget.';
}

/**
 * Classify an aborted run's terminal status from the signal that aborted it:
 * a worker-side wall-clock timeout is run.expired; any other abort (a user
 * cancel, a superseding retry) is run.cancelled. Exported standalone — pure
 * and DB-free — so the tagging is unit-testable without the full executeRun
 * path.
 */
export function classifyAbortedRun(
  signal: AbortSignal | undefined,
): 'cancelled' | 'expired' | 'failed' {
  if (signal?.reason === NATIVE_MUTATION_ABORT_REASON) return 'failed';

  return signal?.reason === RUN_TIMEOUT_ABORT_REASON ||
    signal?.reason === RUN_CEILING_ABORT_REASON
    ? 'expired'
    : 'cancelled';
}

/**
 * The terminal message an aborted run settles with. The expired text comes
 * from the abort REASON (budget vs. execution ceiling), never from the
 * status alone — both settle as run.expired, but only a configured budget
 * may be named.
 */
export function abortedRunMessage(
  status: 'cancelled' | 'expired' | 'failed',
  signal: AbortSignal | undefined,
): string {
  if (status === 'failed')
    return 'Native mutation outcome is unknown; inspect the file before a new attempt.';

  return status === 'expired'
    ? expiredRunMessage(signal)
    : 'Run was cancelled before model inference.';
}
