import { ApiProperty, getSchemaPath } from '@nestjs/swagger';
import { IsBoolean, IsInt, Min } from 'class-validator';

import { type WorkspacePin } from '../workspace-binding';

export class WorkspacePinUpdateDto {
  @ApiProperty({
    type: Number,
    minimum: 0,
    description: 'Current Workspace generation required for the change.',
  })
  @IsInt()
  @Min(0)
  generation!: number;

  @ApiProperty({
    description: 'Whether to keep the pin; false removes it.',
  })
  @IsBoolean()
  pinned!: boolean;
}

export class ActiveWorkspacePinResponse {
  @ApiProperty({ enum: ['active'] })
  kind!: 'active';

  @ApiProperty()
  root!: string;

  @ApiProperty()
  executorId!: string;

  @ApiProperty({ type: Number, minimum: 0 })
  generation!: number;
}

export class UnavailableWorkspacePinResponse {
  @ApiProperty({ enum: ['unavailable'] })
  kind!: 'unavailable';

  @ApiProperty({ type: Number, minimum: 0 })
  generation!: number;
}

export type WorkspacePinResponse =
  | ActiveWorkspacePinResponse
  | UnavailableWorkspacePinResponse;

export function toWorkspacePinResponse(
  pin: WorkspacePin | null | undefined,
): WorkspacePinResponse | null {
  return pin ?? null;
}

export function workspacePinApiSchema() {
  return {
    type: 'object' as const,
    additionalProperties: true,
    nullable: true,
    discriminator: {
      propertyName: 'kind',
      mapping: {
        active: getSchemaPath(ActiveWorkspacePinResponse),
        unavailable: getSchemaPath(UnavailableWorkspacePinResponse),
      },
    },
    oneOf: [
      { $ref: getSchemaPath(ActiveWorkspacePinResponse) },
      { $ref: getSchemaPath(UnavailableWorkspacePinResponse) },
    ],
  };
}
