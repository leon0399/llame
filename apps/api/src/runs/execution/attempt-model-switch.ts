import type { MessagePart } from '../../chats/context-builder';
import type { TenantRunner } from '../../db/tenant-db.service';
import { workerDeadAfterSeconds } from '../../jobs/worker-liveness';
import { effortFor } from '../../models/model-selection';
import { ProviderFailure } from '../../models/provider-failure';
import type { SystemModelCatalogEntry } from '../../models/model-catalog';
import {
  deliverModelSwitch,
  failureTimingOf,
  partsKeptBySwitch,
} from '../model-switch';
import type {
  AttemptRun,
  ExecuteAttemptInput,
  InstanceConfigWithIdentity,
  ModelSwitchDecision,
  RunModelCapability,
  StartDelivered,
} from '../run-execution.service';
import type { AssistantTurnTelemetry } from '../run-reply-finalizer';
import { retryRunTransaction } from '../run-transaction';
import type { SupersededModelOutput } from '../stream-bridge/superseded-output';
import type { AttemptState } from './attempt-state';
import type { PostTurnWork } from './post-turn-work.service';
import type { ProgressLog } from './progress-log';

export interface AttemptModelSwitchDeps {
  readonly state: AttemptState;
  readonly progress: ProgressLog;
  readonly attempt: ExecuteAttemptInput;
  readonly startDelivered: StartDelivered;
  readonly buildAssistantTelemetry: (
    finishReason: null,
    status: 'error',
  ) => AssistantTurnTelemetry;
  readonly tenantDb: TenantRunner;
  readonly instanceConfig: InstanceConfigWithIdentity;
  readonly models: RunModelCapability;
  readonly decideModelSwitch: ModelSwitchDecision;
  readonly postTurnWork: PostTurnWork;
}

/** The model a failed request moves to, and the reply it leaves behind. */
type SwitchTarget = {
  failure: ProviderFailure;
  parts: Array<MessagePart>;
  superseded?: SupersededModelOutput;
  modelId: string;
  toModel: SystemModelCatalogEntry;
  toEffort: string | null;
};

/**
 * What one attempt does when a model request fails and the Run may move to
 * the next candidate of its model role: it asks the failover policy, stores
 * the cut it still owes, and hands the Run to a delivered segment on the
 * target model.
 */
export class AttemptModelSwitch {
  readonly #deps: AttemptModelSwitchDeps;

  constructor(deps: AttemptModelSwitchDeps) {
    this.#deps = deps;
  }

  readonly switchProviderFailure = async (
    failure: ProviderFailure,
    parts: Array<MessagePart>,
    superseded?: SupersededModelOutput,
    afterCut = false,
  ): Promise<AttemptRun | undefined> => {
    const { state, attempt, models } = this.#deps;
    const modelId = attempt.input.client.model;

    const target = await this.#deps.decideModelSwitch({
      selector: attempt.selector,
      modelId,
      origin: attempt.origin,
      failure,
      quotaRequest: state.quotaRequest,
      afterCut,
    });

    if (target === undefined) return undefined;
    const toModel = models.validateModelSelection(target.toModelId);

    const toEffort = effortFor(
      attempt.selectedEffort ?? null,
      toModel,
      target.candidateEffort,
    );

    if (!(await this.#persistOwedSwitchCut(superseded))) return undefined;

    return this.#commitModelSwitch({
      failure,
      parts,
      superseded,
      modelId,
      toModel,
      toEffort,
    });
  };

  readonly trySwitchStreamFailure = async (
    error: unknown,
    callSignal: AbortSignal | undefined,
  ): Promise<AttemptRun | undefined> => {
    const { state, progress } = this.#deps;

    if (
      !(error instanceof ProviderFailure) ||
      error.superseded !== undefined ||
      callSignal?.aborted
    ) {
      return undefined;
    }

    progress.flushDeltas();
    await state.deltaWrites;

    if (state.progressWriteFailed) return undefined;

    const retained = partsKeptBySwitch(
      state.collector.parts(),
      state.step.modelOutputStart,
    );

    state.markSendDiscarded();

    return this.switchProviderFailure(error, retained, {
      fromSequence: state.step.startSequence,
      step: state.currentStepNumber,
    });
  };

  async #persistOwedSwitchCut(
    superseded: SupersededModelOutput | undefined,
  ): Promise<boolean> {
    const { state, progress } = this.#deps;

    if (
      state.owedCut !== undefined &&
      superseded !== state.owedCut.superseded
    ) {
      progress.persistFencedModelEvent(
        'model.superseded',
        state.owedCut.superseded,
      );
      await state.deltaWrites;
    }

    return !state.progressWriteFailed;
  }

  async #commitModelSwitch(
    switching: SwitchTarget,
  ): Promise<AttemptRun | undefined> {
    const { attempt, models } = this.#deps;
    const { input } = attempt;
    const telemetry = this.#deps.buildAssistantTelemetry(null, 'error');

    const switched = await this.#storeModelSwitch(switching, telemetry);

    if (switched === undefined) return undefined;

    await this.#deps.postTurnWork.afterAssistantTurn(
      switched.closedReply,
      input.userId,
      telemetry,
    );

    return await this.#deps.startDelivered(
      {
        kind: 'delivered',
        cause: 'failover',
        attemptId: switched.attemptId,
        message: switched.message,
        closedReply: switched.closedReply,
      },
      {
        client: models.createClient(switching.toModel.id),
        effort: switching.toEffort ?? undefined,
      },
    );
  }

  #storeModelSwitch(
    switching: SwitchTarget,
    telemetry: AssistantTurnTelemetry,
  ) {
    const { attempt, tenantDb, models } = this.#deps;
    const { input } = attempt;

    return retryRunTransaction(() =>
      tenantDb.runAs(input.userId, (tx) =>
        deliverModelSwitch(tx, {
          delivery: {
            run: { runId: input.runId, userId: input.userId },
            attemptId: attempt.attemptId,
            modelCompleted: { finishReason: null, telemetry },
            live: {
              chatId: input.chatId,
              inReplyTo: input.userMessage.id,
              parts: switching.parts,
              telemetry,
            },
            models: this.#deps.instanceConfig.config.models,
            deadWorkerAfterSeconds: workerDeadAfterSeconds(
              this.#deps.instanceConfig.config,
            ),
            ...(switching.superseded !== undefined && {
              superseded: switching.superseded,
            }),
          },
          fromModel: models.validateModelSelection(switching.modelId),
          toModel: switching.toModel,
          toEffort: switching.toEffort,
          failureClass: switching.failure.code,
          origin: 'policy',
          failureTiming: failureTimingOf(switching.failure),
        }),
      ),
    );
  }
}
