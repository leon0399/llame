import type { AcceptedTurnPlacement } from '../../chats/accepted-turn-parts.repository';
import type { MessagePart } from '../../chats/context-builder';
import {
  createToolAvailabilityItem,
  deriveToolAvailabilityPayload,
  deriveToolAvailabilityPayloadFromStates,
} from '../../chats/context-item-producers';
import type { Chat, Run, TurnToolAvailabilityEntry } from '../../db/schema';
import type { AttemptToolCatalog } from '../context/effective-context-resolver';
import type { WorkspaceWrites } from '../run-execution.service';
import type { CompletedRunWithTrigger } from '../runs-repository';

export type WorkspaceStagedContext = {
  readonly parts: Array<MessagePart>;
  readonly writes?: WorkspaceWrites;
};

export type AttemptStagedContext = {
  stagedParts: Array<MessagePart>;
  placement: AcceptedTurnPlacement;
  /** Whether the dispatch drops the stored model-switch items before storing. */
  removesModelSwitch: boolean;

  skillCatalogNoticeTold?: NonNullable<Chat['skillCatalogTold']>;
  workspaceWrites?: WorkspaceWrites;
};

/** The turns an attempt's staged items are judged against. */
export type DisclosureBaseline = {
  /** This Run's availability record, written once an attempt dispatched. */
  readonly ownAvailability: Run['turnToolAvailability'];
  /** `usage.modelId` of the latest prior reply in the Chat (design D5). */
  readonly previousReplyModelId: string | undefined;
  /** The most recent dispatched predecessor turn (design D11). */
  readonly previousDispatched: CompletedRunWithTrigger | undefined;
  /** Whether an earlier Run of this same turn dispatched (turn-actions D8). */
  readonly priorTurnDispatched: boolean;
  /** Whether this turn opens a new disclosure epoch (design D7). */
  readonly startsEpoch: boolean;
};

/**
 * The availability reminder this attempt stages. A retry after a dispatch
 * compares against the record that dispatch stored, so a reminder names only
 * what changed since; a checkpoint this attempt published starts a new epoch,
 * judged as any first dispatch is.
 */
export function deriveAttemptAvailabilityItem(input: {
  runId: string;
  baseline: DisclosureBaseline;
  manifest: AttemptToolCatalog['availabilityManifest'];
  afterPublication: boolean;
}): MessagePart | undefined {
  const { ownAvailability, previousDispatched, startsEpoch } = input.baseline;
  let previous: Array<TurnToolAvailabilityEntry> | undefined;

  if (ownAvailability !== null && !input.afterPublication) {
    previous = ownAvailability;
  } else if (!startsEpoch) {
    previous = previousDispatched?.run.turnToolAvailability ?? undefined;
  }

  const payload =
    previous === undefined
      ? deriveToolAvailabilityPayload({ current: input.manifest })
      : deriveToolAvailabilityPayloadFromStates({
          current: input.manifest,
          previous,
        });

  return payload
    ? createToolAvailabilityItem({ runId: input.runId, payload })
    : undefined;
}
