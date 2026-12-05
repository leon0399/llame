import type {
  DerivedDecision,
  DerivedDecisionRecord,
} from '../../tools/permissions';
import {
  MAX_ADDRESS_DECISIONS,
  MAX_DERIVED_DECISIONS,
} from '../run-events/run-event-payload';

/** Adapter locator decisions have their own cap and cannot crowd out hops or probes. */
const MAX_ADAPTER_DECISIONS = 16;

export function appendDerivedDecision(
  decisions: Array<DerivedDecisionRecord>,
  decision: DerivedDecision,
): void {
  const isAddress = decision.kind === 'address';
  const isAdapter = decision.kind === 'adapter';
  let recordedCount = 0;

  for (const recorded of decisions) {
    const sameAddress = isAddress && recorded.kind === 'address';
    const sameAdapter = isAdapter && recorded.kind === 'adapter';

    const sameGeneric =
      !isAddress &&
      !isAdapter &&
      recorded.kind !== 'address' &&
      recorded.kind !== 'adapter';

    if (sameAddress || sameAdapter || sameGeneric) recordedCount += 1;
  }

  const limit = isAddress
    ? MAX_ADDRESS_DECISIONS
    : isAdapter
      ? MAX_ADAPTER_DECISIONS
      : MAX_DERIVED_DECISIONS;

  if (recordedCount >= limit) return;
  decisions.push(
    decision.count === undefined
      ? { ...decision.decision, kind: decision.kind }
      : { ...decision.decision, kind: decision.kind, count: decision.count },
  );
}
