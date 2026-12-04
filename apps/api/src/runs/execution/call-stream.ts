import type { ProviderFailure } from '../../models/provider-failure';
import type {
  AttemptRun,
  FailedSendCut,
  PreparedExecutionContext,
} from '../run-execution.service';

/** What a send that failed after its started calls hands the next call. */
export type PendingFailedSend = {
  readonly failure?: ProviderFailure;
  readonly cut?: FailedSendCut;
};

/** What a call continues from the call before it. */
export type CallStreamOptions = {
  readonly requestRetriesUsed?: number;
  readonly skipInitialContextPreparation?: boolean;
  readonly pendingFailedSend?: PendingFailedSend;
};

/** Starts one model call of the attempt; the continuations of a call re-enter it. */
export type CallStream = (
  callMessages: PreparedExecutionContext['messages'],
  stepBase: number,
  options?: CallStreamOptions,
) => Promise<AttemptRun>;
