import { systemReadTool } from '../../tools/registry';
import { Inject, Injectable } from '@nestjs/common';
import { type WorkspaceRootCell } from '../../machines/workspace-path';
import { type PermissionMode } from '../../db/schema/permission-mode';
import { partsToText } from '../../chats/context-builder';
import { parseSkillMentions } from '../../skills/skill-mention';
import { ActivationPartsRepository } from '../../chats/activation-parts.repository';
import { activateSkills } from '../../skills/skill-activation';
import { ORIGIN_SKILL_ACTIVATION } from '../run-events/tool-activity-origin';
import { TenantDbService } from '../../db/tenant-db.service';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { AttemptSystemReads } from './attempt-system-reads.service';
import type {
  ExecuteRunInput,
  InstanceConfigWithIdentity,
} from '../run-execution.service';

@Injectable()
export class AttemptSkillActivation {
  constructor(
    private readonly tenantDb: TenantDbService,
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    private readonly systemReads: AttemptSystemReads,
  ) {}

  /**
   * Load the skills this Run's triggering user message named explicitly.
   *
   * The mention set is derived from the STORED user text — the trusted copy,
   * re-derivable at any time — and never from assistant output, tool results,
   * or context items. Loading goes through `runTool` with the bound read
   * declaration, under the same trusted context builder and permission policy
   * a model-initiated call uses, so activation can neither invent authority nor
   * bypass #763's admission.
   *
   * Activation is a `read`, so it shares a proactive read's availability: a Run
   * without `read` in `tools.allowed` activates nothing, in every permission
   * mode, as prompt imports and instruction loading do.
   *
   * Returns the turn's selection set, which every later skill read in this Run
   * carries: a manual-only skill the user named stays readable for this Run's
   * tool calls and refuses again on a turn that does not name it.
   */
  async activateMentionedSkills(
    input: ExecuteRunInput,
    nativeDeliverySequence: number,
    workspaceRoot: WorkspaceRootCell,
    effectivePermissionMode: PermissionMode,
    attemptId: string,
    followUp: boolean,
  ): Promise<ReadonlySet<string>> {
    const config = this.instanceConfig.config;

    if (
      !config.tools.allowed.includes('read') ||
      (config.skills.directories.length === 0 &&
        workspaceRoot.current() === undefined)
    ) {
      return new Set();
    }

    // `partsToText` keeps only text parts: not context items, tool output,
    // reasoning, or attachments. Activation scans exactly the user's own words.
    const text = partsToText(input.userMessage.parts);
    const mentions = parseSkillMentions(text);

    if (mentions.length === 0) return new Set();

    const baseContext = this.systemReads.buildSystemReadContext(
      input,
      nativeDeliverySequence,
      workspaceRoot,
      effectivePermissionMode,
      attemptId,
    );

    // What a prior attempt of this Run already resolved. Reading it first is
    // what makes recovery replay stored observations rather than re-reading a
    // package that may have changed. A follow-up Run reads the whole message
    // instead, so it activates no skill an earlier Run of the turn already
    // did (turn-actions D8).
    const resolved = await this.tenantDb.runAs(input.userId, (tx) =>
      new ActivationPartsRepository(tx).resolvedSkills({
        id: input.userMessage.id,
        chatId: input.chatId,
        // A follow-up Run reads the whole message, so it activates no skill an
        // earlier Run of the turn already did (turn-actions D8).
        ...(!followUp && { runId: input.runId }),
      }),
    );

    const outcome = await activateSkills({
      mentions,
      resolved,
      runId: input.runId,
      readTool: systemReadTool(),
      toolContext: baseContext,
      callTimeoutSeconds: this.instanceConfig.config.tools.callTimeoutSeconds,
      activity: {
        admitted: (toolCallId, toolInput, decision) =>
          this.systemReads.recordSystemReadAdmission(
            input,
            toolCallId,
            toolInput,
            ORIGIN_SKILL_ACTIVATION,
            decision,
          ),
        completed: (toolCallId, result) =>
          this.systemReads.recordSystemReadCompletion(
            input,
            toolCallId,
            ORIGIN_SKILL_ACTIVATION,
            result,
          ),
      },
    });

    if (outcome.items.length > 0) {
      await this.tenantDb.runAs(input.userId, (tx) =>
        new ActivationPartsRepository(tx).appendForRun({
          id: input.userMessage.id,
          chatId: input.chatId,
          runId: input.runId,
          items: outcome.items,
        }),
      );
    }

    return outcome.selection;
  }
}
