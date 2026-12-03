import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsInt, Min } from 'class-validator';

import { type ChatWorkspace } from '../workspace-binding';
import type { WorkspacePin } from '../../db/schema';

export class WorkspacePinUpdateDto {
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description: 'Current Workspace generation required for the change.',
  })
  @IsInt()
  @Min(0)
  generation!: number;

  @ApiProperty({
    type: String,
    enum: ['workspace-write', null],
    nullable: true,
  })
  @IsIn(['workspace-write', null])
  pin!: WorkspacePin | null;
}

export class ChatWorkspaceResponse implements ChatWorkspace {
  @ApiProperty({ type: String, nullable: true })
  root!: string | null;

  @ApiProperty({
    type: String,
    enum: ['workspace-write', null],
    nullable: true,
  })
  pin!: WorkspacePin | null;
}
