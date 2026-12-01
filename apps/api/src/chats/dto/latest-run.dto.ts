import { ApiExtraModels, ApiProperty } from '@nestjs/swagger';
import { isNumber, isRecord, isString } from '@workspace/runtime-safety';

import {
  toQuotaWaitResponse,
  QuotaWaitResponse,
} from '../../runs/dto/quota-wait.dto';

import {
  followUpActions,
  runKinds,
  runStatus,
  type FollowUpAction,
  type Run,
  type RunKind,
  type RunStatus,
} from '../../db/schema';
import {
  PERMISSION_MODES,
  type PermissionMode,
} from '../../tools/permissions/permission-mode';
import {
  ActiveWorkspacePinResponse,
  UnavailableWorkspacePinResponse,
  toWorkspacePinResponse,
  type WorkspacePinResponse,
  workspacePinApiSchema,
} from './workspace-pin.dto';

/**
 * The Chat's newest Run, reported by its history read (turn-actions D12): the
 * Run the follow-up actions judge and the accepted settings it records.
 */
@ApiExtraModels(ActiveWorkspacePinResponse, UnavailableWorkspacePinResponse)
export class ChatLatestRunResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: [...runKinds] })
  kind!: RunKind;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The user message this Run executes.',
  })
  messageId!: string | null;

  @ApiProperty({ enum: [...runStatus.enumValues] })
  status!: RunStatus;

  @ApiProperty({
    type: String,
    nullable: true,
    enum: [...followUpActions],
    description:
      'The follow-up action that started this Run, or null for a chat send.',
  })
  followUpAction!: FollowUpAction | null;

  @ApiProperty({
    description:
      'The `@role` or model id the Run recorded when it was admitted.',
  })
  selector!: string;

  @ApiProperty()
  modelId!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The effort the Run executes with; null sends no effort.',
  })
  effort!: string | null;

  @ApiProperty({ enum: [...PERMISSION_MODES] })
  permissionMode!: PermissionMode;

  @ApiProperty({ ...workspacePinApiSchema() })
  workspacePin!: WorkspacePinResponse | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The terminal message of a failed or expired Run, the same text its ' +
      'stream error frame carries; null for any other Run or none recorded.',
  })
  error!: string | null;

  @ApiProperty({ type: String, nullable: true })
  errorCode!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  errorResetsAt!: number | null;

  @ApiProperty({ type: () => QuotaWaitResponse, nullable: true })
  quotaWait!: QuotaWaitResponse | null;
}

/** Safe code/reset metadata is reported only for a failed Run. */
function runErrorMetadata(
  run: Run,
): Pick<ChatLatestRunResponse, 'errorCode' | 'errorResetsAt'> {
  if (run.status !== 'failed' || !isRecord(run.error)) {
    return { errorCode: null, errorResetsAt: null };
  }

  const code = run.error['code'];
  const resetsAt = run.error['resetsAt'];

  return {
    errorCode: isString(code) ? code : null,
    errorResetsAt:
      isNumber(resetsAt) && Number.isFinite(resetsAt) ? resetsAt : null,
  };
}

/** The message a failed or expired Run's stream sent in its `error` frame, or
 *  null: a cancelled Run's stream sends none, though the row records why. */
function runErrorMessage(run: Run): string | null {
  if (run.status !== 'failed' && run.status !== 'expired') return null;

  if (!isRecord(run.error)) return null;
  const message = run.error['message'];

  return isString(message) ? message : null;
}

export function toChatLatestRunResponse(run: Run): ChatLatestRunResponse {
  return {
    id: run.id,
    kind: run.kind,
    messageId: run.messageId,
    status: run.status,
    followUpAction: run.followUpAction,
    selector: run.selector,
    modelId: run.modelId,
    effort: run.effort,
    permissionMode: run.permissionMode,
    workspacePin: toWorkspacePinResponse(run.workspacePin),
    error: runErrorMessage(run),
    ...runErrorMetadata(run),
    quotaWait: toQuotaWaitResponse(run.status, run.awaiting),
  };
}
