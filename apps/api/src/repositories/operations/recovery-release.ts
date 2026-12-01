import { ExecutionPathFailureReason } from '@workspace/machine-protocol';

import {
  type CheckoutRemovalOperation,
  type ExecutionPathUse,
} from '../../db/schema';
import type { MachineConnector } from '../../machines/machine-connector.service';
import { OperatorRecoveryError } from './recovery-errors';

type ExecutionPathSession = Awaited<
  ReturnType<MachineConnector['executionPathsClient']>
>;

export async function releaseRemovalEvidence(
  session: ExecutionPathSession,
  operation: CheckoutRemovalOperation,
): Promise<void> {
  if (operation.daemonEpoch === null || operation.evidenceId === null) return;

  const response = await session.client.releaseWorktreeRemoval(
    {
      ack: {
        epoch: operation.daemonEpoch,
        evidenceId: operation.evidenceId,
      },
    },
    session.callOptions(),
  );

  if (response.result.case === 'released') return;

  if (response.result.case !== 'failure')
    throw new OperatorRecoveryError('Private removal evidence remains held.');

  if (
    response.result.value.reason === ExecutionPathFailureReason.STALE_EPOCH ||
    response.result.value.reason ===
      ExecutionPathFailureReason.REMOVAL_NOT_FOUND
  )
    return;

  throw new OperatorRecoveryError('Private removal evidence remains held.');
}

export async function releaseUseEvidence(
  session: ExecutionPathSession,
  use: ExecutionPathUse,
): Promise<void> {
  if (use.daemonEpoch === null || use.evidenceId === null) return;

  const response = await session.client.releaseExecutionPathUse(
    {
      ack: { epoch: use.daemonEpoch, evidenceId: use.evidenceId },
    },
    session.callOptions(),
  );

  if (response.result.case === 'released') return;

  if (response.result.case !== 'failure')
    throw new OperatorRecoveryError(
      'Private execution-path evidence remains held.',
    );

  if (
    response.result.value.reason === ExecutionPathFailureReason.STALE_EPOCH ||
    response.result.value.reason === ExecutionPathFailureReason.USE_NOT_FOUND
  )
    return;

  throw new OperatorRecoveryError(
    'Private execution-path evidence remains held.',
  );
}
