import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { isRecord } from '@workspace/runtime-safety';

import { isModelFailoverItem } from '../../chats/accepted-turn-parts.repository';
import { MessagesRepository } from '../../chats/chats-repository';
import type { MessagePart } from '../../chats/context-builder';
import type { AuthoredContextItemPart } from '../../chats/context-item';
import {
  createModelChangeItem,
  createTemporalItem,
  createWorkspaceDetachNoticeItem,
  createWorkspaceSnapshotItem,
  formatWorkspaceTold,
  parseWorkspaceTold,
  workspacePinNotice,
} from '../../chats/context-item-producers';
import {
  createInterruptedItem,
  stoppedCallsOf,
} from '../../chats/interrupted-notice';
import {
  createRecencyDigestItem,
  type DigestState,
  renderRecencyDigestNotice,
} from '../../chats/recency-digest-item';
import {
  type RecencyDigestResolution,
  type RecencyDigestResolver,
  RecencyDigestService,
} from '../../chats/recency-digest.service';
import { createRegenerateNoticeItem } from '../../chats/regenerate-notice';
import {
  type ChatWorkspace,
  isWorkspaceDetachReason,
} from '../../chats/workspace-binding';
import type { Chat } from '../../db/schema';
import type { Db } from '../../db/tenant-db.service';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { MachineConnector } from '../../machines/machine-connector.service';
import {
  MemoryService,
  type MemorySettingsBindingResolver,
} from '../../memory/memory.service';
import { currentMachine } from '../../machines/workspace-path';
import type { AttemptToolCatalog } from '../context/effective-context-resolver';
import { createJobNoticeContext } from '../job-notices/job-notice-context';
import {
  machineAvailabilityNarration,
  type MachineWorkspaceState,
} from '../context/machine-workspace';
import { readCreatedFlags } from '../persistence/run-created-flags';
import {
  currentSegmentState,
  findEarlierSegmentBaseline,
} from '../run-segment-queries';
import { RunEventsRepository, RunsRepository } from '../runs-repository';
import type {
  WorkspaceWrites,
  AttemptPromptContext,
  ExecuteRunInput,
  InstanceConfigWithIdentity,
} from '../run-execution.service';
import {
  type AttemptStagedContext,
  type DisclosureBaseline,
  type WorkspaceStagedContext,
  deriveAttemptAvailabilityItem,
} from './attempt-staged-context';

@Injectable()
export class AttemptStagedContextService {
  private readonly logger = new Logger(AttemptStagedContextService.name);

  constructor(
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    @Inject(MemoryService)
    private readonly memory: MemorySettingsBindingResolver,
    @Inject(RecencyDigestService)
    private readonly recencyDigest: RecencyDigestResolver,
    @Optional()
    @Inject(MachineConnector)
    private readonly machineConnector?: MachineConnector,
  ) {}

  async deriveAttemptStagedContext(input: {
    tx: Db;
    digestState: DigestState;
    input: ExecuteRunInput;
    prompt: AttemptPromptContext;
    effectiveContext: AttemptToolCatalog;
    afterPublication: boolean;
    /** The bound Machine Workspace's availability as this attempt decided it. */
    machine: MachineWorkspaceState | undefined;
    /** Whether this Run follows up an earlier Run of the same turn. */
    followUp: boolean;
  }): Promise<AttemptStagedContext> {
    const baseline = await this.resolveDisclosureBaseline(
      input.tx,
      input.input,
      input.prompt,
      input.followUp,
    );

    // The first dispatch stores the model switch and temporal anchor on the
    // accepted turn. Follow-up Runs keep that temporal item; Regenerate alone
    // replaces the serving-model comparison (turn-actions D8).
    const priorDispatch =
      baseline.ownAvailability !== null || baseline.priorTurnDispatched;

    // The model-switch item is the one exception to the keep rule: it names the
    // model of an earlier Run, so the first dispatch of a Regenerate Run
    // compares again and replaces it (turn-actions D8).
    const regenerateFirstDispatch =
      input.input.followUpAction === 'regenerate' &&
      baseline.ownAvailability === null;

    const stagedParts: Array<MessagePart> = [];

    // A delivered interrupt leads its message with the notice, authored by the
    // segment's first dispatch (run-steering D7).
    if (baseline.ownAvailability === null) {
      const interrupted = await this.deliveredInterrupt(input.tx, input.input);

      if (interrupted !== undefined) stagedParts.push(interrupted);
    }

    // A boundary-delivered job notice is authored at the trigger's first
    // dispatch so its output is present in both the measured and sent request.
    if (baseline.ownAvailability === null) {
      stagedParts.push(
        ...(await createJobNoticeContext({
          tx: input.tx,
          chatId: input.input.chatId,
          ownerUserId: input.input.userId,
          messageId: input.input.userMessage.id,
          runId: input.input.runId,
        })),
      );
    }

    // A stored switch item on the trigger already names the transition this
    // turn took: a switch segment carries its own `failover` item, and a retry
    // or Continue keeps the item its earlier dispatch stored. Only a
    // Regenerate's first dispatch replaces it with its own comparison.
    if (
      regenerateFirstDispatch ||
      (!priorDispatch &&
        !input.input.userMessage.parts.some(isModelFailoverItem))
    ) {
      const modelChange = this.deriveModelChangeItem(
        baseline,
        input.input,
        input.prompt,
      );

      if (modelChange !== undefined) stagedParts.push(modelChange);
    }

    // The notice a Regenerate owes the turn follows the switch that names the
    // model making the new attempt. Admission decided once per turn and recorded
    // the answer in `run.created`, so every attempt reads the same value; its
    // own first dispatch stores it, so a retry keeps the stored copy
    // (turn-actions D9).
    const owesNotice =
      regenerateFirstDispatch &&
      (await readCreatedFlags(input.tx, input.input.runId, input.input.userId))
        .notice;

    if (owesNotice) {
      stagedParts.push(
        createRegenerateNoticeItem({ runId: input.input.runId }),
      );
    }

    const availability = deriveAttemptAvailabilityItem({
      runId: input.input.runId,
      baseline,
      manifest: input.effectiveContext.availabilityManifest,
      afterPublication: input.afterPublication,
    });

    if (availability !== undefined) stagedParts.push(availability);

    const workspaceContext = this.deriveWorkspaceContext({
      runId: input.input.runId,
      workspace: {
        root: input.prompt.chat.workspaceRoot,
        pin: input.prompt.chat.workspacePin,
      },
      chat: input.prompt.chat,
      latestCheckpointId: input.prompt.checkpoint?.id ?? null,
      machine: input.machine,
    });

    stagedParts.push(...workspaceContext.parts);
    const workspaceWrites = workspaceContext.writes;
    // Workspace items are rail-only and precede the skill catalog notice.
    // Their text never enters the system prompt.
    const skillNotice = input.prompt.skillState.notice;

    if (skillNotice !== undefined) {
      stagedParts.push(skillNotice.item);
    }

    stagedParts.push(
      ...(await this.resolveAttemptDigestParts({
        tx: input.tx,
        input: input.input,
        prompt: input.prompt,
        state: input.digestState,
      })),
    );

    if (!priorDispatch) {
      stagedParts.push(
        createTemporalItem({
          runId: input.input.runId,
          instant: new Date(),
          timeZone: input.prompt.instanceTimezone,
        }),
      );
    }

    return {
      stagedParts,
      placement: priorDispatch ? 'append' : 'rank',
      removesModelSwitch: regenerateFirstDispatch,

      ...(workspaceWrites !== undefined && { workspaceWrites }),
      ...(skillNotice !== undefined && {
        // The decision hands back a readonly list; the column holds a mutable
        // array, so the value is copied rather than shared.
        skillCatalogNoticeTold: [...skillNotice.told],
      }),
    };
  }

  private async resolveDisclosureBaseline(
    tx: Db,
    run: ExecuteRunInput,
    prompt: AttemptPromptContext,
    followUp: boolean,
  ): Promise<DisclosureBaseline> {
    const runsRepo = new RunsRepository(tx);
    // A segment dispatches once: the Run's availability record names the
    // latest segment that did, so only a request after the latest delivery
    // makes this attempt a retry (run-steering D3).
    const segment = await currentSegmentState(tx, run.runId, run.userId);

    // An earlier attempt of this segment dispatched when its dispatch
    // transaction wrote the Run's availability record (`[]` included). Its
    // items stay on the trigger and its told state has advanced, so this
    // attempt derives only what they do not already tell and appends it
    // (design D2).
    const ownAvailability = segment.dispatched
      ? ((await runsRepo.findById(run.runId, run.userId))
          ?.turnToolAvailability ?? null)
      : null;

    // Model selection is established by any reply, failed and checkpointed
    // ones included (design D5): a failed reply's switch item was stored at its
    // dispatch, and a checkpoint can absorb every earlier reply.
    const previousReplyModelId = await new MessagesRepository(
      tx,
    ).findLatestReplyModelIdBefore(run.chatId, run.userId, run.userMessage.seq);

    // The baseline is the most recent *dispatched* turn (design D11): a run
    // whose dispatch stored its items has told the model what they say, even
    // if it later failed, while a run that ended before any request told it
    // nothing and must not mask the state the turns before it established.
    // A follow-up Run can be the second Run of its own turn, so its baseline
    // is the most recent dispatched Run of that turn itself when there is one
    // (turn-actions D8); every other Run compares with the turns before it.
    // A delivery moved the Run onto this message, so the Run's own earlier
    // segment is the most recent dispatched turn, and only its replies reach
    // it (run-steering D3).
    const earlierSegment = segment.delivered
      ? await findEarlierSegmentBaseline(tx, {
          chatId: run.chatId,
          userId: run.userId,
          runId: run.runId,
          beforeSeq: run.userMessage.seq,
        })
      : undefined;

    const previousDispatched = followUp
      ? await runsRepo.findDispatchedBaselineForTurn(run.chatId, run.userId, {
          messageId: run.userMessage.id,
          beforeSeq: run.userMessage.seq,
        })
      : (earlierSegment ??
        (await runsRepo.findMostRecentDispatchedByChatMessageSequence(
          run.chatId,
          run.userId,
          { beforeSeq: run.userMessage.seq },
        )));

    // The follow-up lookup reaches this message's own earlier Run, so its
    // result already answers whether an earlier attempt of the turn told the
    // model what its items say.
    const priorTurnDispatched =
      followUp && previousDispatched?.run.messageId === run.userMessage.id;

    // Every newly active compaction checkpoint starts a new disclosure epoch,
    // judged against that same dispatched-turn baseline by sequence rather
    // than by time: a checkpoint published inside this Run's own attempt has a
    // later createdAt but a boundary above its predecessor's turn, and a
    // retried assistant row keeps its sequence (design D7).
    const startsEpoch =
      previousDispatched === undefined ||
      (prompt.checkpoint !== undefined &&
        prompt.checkpoint.absorbedThroughSeq >=
          previousDispatched.triggeringUserSeq);

    return {
      ownAvailability,
      previousReplyModelId,
      previousDispatched,
      priorTurnDispatched,
      startsEpoch,
    };
  }

  /**
   * The switch item compares this attempt's model with the latest prior
   * reply's recorded model, not the dispatched baseline the availability and
   * epoch comparison uses (design D5).
   */
  private deriveModelChangeItem(
    baseline: DisclosureBaseline,
    run: ExecuteRunInput,
    prompt: AttemptPromptContext,
  ): MessagePart | undefined {
    const { previousReplyModelId } = baseline;

    // Compared with the catalog id the item names as the new model, so a
    // notice is authored only when the two ids it states actually differ.
    if (
      previousReplyModelId === undefined ||
      previousReplyModelId === prompt.model.id
    ) {
      return undefined;
    }

    // The reply records the selected id alone, and the body names the model
    // that id belonged to, so it is resolved against the operator catalog this
    // service already reads at construction. A model the catalog no longer
    // carries is named by its bare id.
    const previousModel = this.instanceConfig.config.models.find(
      (model) => model.id === previousReplyModelId,
    );

    return createModelChangeItem({
      oldModel: previousModel ?? { id: previousReplyModelId },
      newModel: prompt.model,
      runId: run.runId,
    });
  }

  private deriveWorkspaceContext(input: {
    runId: string;
    workspace: ChatWorkspace;
    chat: Chat;
    latestCheckpointId: string | null;
    /** The current Machine's availability as this attempt decided it. */
    machine: MachineWorkspaceState | undefined;
  }): WorkspaceStagedContext {
    const currentRoot = input.chat.workspaceRoot;
    const latestCheckpointId = input.latestCheckpointId;
    const defaultMachine = this.machineConnector?.defaultMachine();

    // The bound root's Machine, else `machines.default`: the same current
    // Machine every path of this attempt resolves on.
    const machineName = currentMachine({
      ...(currentRoot !== null && { workspaceRoot: currentRoot }),
      ...(defaultMachine !== undefined && { defaultMachine }),
    });

    // Epoch rule: a told state recorded against an earlier checkpoint (or
    // none) is absent, so the first request after a checkpoint re-tells.
    const told =
      input.chat.workspaceToldFrom === latestCheckpointId
        ? parseWorkspaceTold(input.chat.workspaceTold)
        : undefined;

    const toldValue =
      machineName === undefined
        ? null
        : formatWorkspaceTold(machineName, currentRoot);

    // A snapshot is owed whenever the current Machine or root differs from
    // what this epoch told. A value written before the format carried a
    // Machine compares on its root alone. Nothing can be named without a
    // current Machine, so an unbound Chat with no default narrates nothing.
    const snapshotOwed =
      machineName !== undefined &&
      (told === undefined ||
        told.root !== currentRoot ||
        (told.machine !== undefined && told.machine !== machineName));

    const rawDetachReason = input.chat.workspaceDetachReason;

    const detachReason =
      rawDetachReason !== null && isWorkspaceDetachReason(rawDetachReason)
        ? rawDetachReason
        : null;

    const parts: Array<MessagePart> = [];
    let writes: WorkspaceWrites | undefined;
    let toldAvailable: boolean | undefined;

    if (input.workspace.pin != null) {
      parts.push(workspacePinNotice(input.runId, input.workspace));
    }

    if (snapshotOwed && machineName !== undefined) {
      parts.push(
        createWorkspaceSnapshotItem({
          runId: input.runId,
          root: currentRoot,
          machine: machineName,
        }),
      );
      writes = {
        told: toldValue,
        toldFrom: latestCheckpointId,
        clearDetachReason: detachReason !== null,
      };
    }

    // One narration per availability transition: the state the Chat was last
    // told about against the one this attempt decided. A removed Machine is
    // the detach notice's story, not this one. The told availability belongs
    // to the Machine it was told for: a new current Machine (`machines.default`
    // changed, a new binding) starts from nothing told, so its first
    // observation only narrates an unreachable Machine.
    const machine = input.machine;

    const toldAvailability =
      told?.machine === machineName ? input.chat.workspaceToldAvailable : null;

    const narration = machineAvailabilityNarration({
      runId: input.runId,
      machine,
      toldAvailable: toldAvailability,
    });

    if (narration !== undefined) {
      parts.push(narration.part);
      toldAvailable = narration.available;
      writes ??= {
        told: toldValue,
        toldFrom: latestCheckpointId,
        clearDetachReason: false,
      };
    }

    if (detachReason !== null) {
      parts.push(
        createWorkspaceDetachNoticeItem({
          runId: input.runId,
          reason: detachReason,
          ...(machine?.removed === true && { machine: machine.name }),
        }),
      );
      writes ??= {
        told: toldValue,
        toldFrom: latestCheckpointId,
        clearDetachReason: true,
      };
    }

    return {
      parts,
      ...(writes !== undefined && {
        writes: {
          ...writes,
          ...(toldAvailable !== undefined && { available: toldAvailable }),
        },
      }),
    };
  }

  private async resolveAttemptDigestParts(input: {
    tx: Db;
    input: ExecuteRunInput;
    prompt: AttemptPromptContext;
    state: DigestState;
  }): Promise<Array<MessagePart>> {
    if (!input.prompt.shareRecentChats.shareRecentChats) return [];

    const { state } = input;

    let candidate: RecencyDigestResolution;

    try {
      candidate = await this.recencyDigest.resolveCandidate(
        input.input.userId,
        input.input.chatId,
      );
    } catch {
      this.logger.error('recency_digest_resolution_failed');

      return [];
    }

    if (
      !(await this.memory.getForOwnerForBinding(input.tx, input.input.userId))
        .shareRecentChats
    ) {
      return [];
    }

    if (state.baseline === undefined) {
      try {
        return [
          createRecencyDigestItem({
            runId: input.input.runId,
            payload: {
              version: 1,
              kind: 'baseline',
              announced: candidate.announced,
              association: input.prompt.checkpoint
                ? {
                    kind: 'checkpoint',
                    checkpointId: input.prompt.checkpoint.id,
                  }
                : { kind: 'origin', chatId: input.input.chatId },
            },
            body: this.recencyDigest.renderBaseline(candidate),
          }),
        ];
      } catch {
        this.logger.error('recency_digest_resolution_failed');

        return [];
      }
    }

    const change = await this.recencyDigest.deriveChanges({
      tx: input.tx,
      ownerUserId: input.input.userId,
      currentChatId: input.input.chatId,
      candidate,
      announced: state.announced,
    });

    if (change.additions.length === 0 && change.corrections.length === 0) {
      return [];
    }

    if (
      !(await this.memory.getForOwnerForBinding(input.tx, input.input.userId))
        .shareRecentChats
    ) {
      return [];
    }

    try {
      return [
        createRecencyDigestItem({
          runId: input.input.runId,
          payload: {
            version: 1,
            kind: 'notice',
            announced: change.announced,
            association: input.prompt.checkpoint
              ? { kind: 'checkpoint', checkpointId: input.prompt.checkpoint.id }
              : { kind: 'origin', chatId: input.input.chatId },
          },
          body: renderRecencyDigestNotice(change),
        }),
      ];
    } catch {
      this.logger.error('recency_digest_resolution_failed');

      return [];
    }
  }

  /**
   * The `interrupted` notice for the message this attempt runs, when an
   * interrupt delivered it: read back from the `run.delivered` event, which
   * names the delivered message and the calls the stop killed. Only the
   * segment's first dispatch calls this; a retry finds the notice stored on
   * the message.
   */
  private async deliveredInterrupt(
    tx: Db,
    input: ExecuteRunInput,
  ): Promise<AuthoredContextItemPart | undefined> {
    const delivered = await new RunEventsRepository(tx).listByRunId(
      input.runId,
      input.userId,
      { eventTypes: ['run.delivered'] },
    );

    const event = delivered.findLast(
      ({ payload }) =>
        isRecord(payload) && payload['messageId'] === input.userMessage.id,
    );

    if (!isRecord(event?.payload) || event.payload['cause'] !== 'interrupt') {
      return undefined;
    }

    return createInterruptedItem({
      runId: input.runId,
      stoppedCalls: stoppedCallsOf(event.payload),
    });
  }
}
