import {
  ApiExtraModels,
  ApiProperty,
  ApiPropertyOptional,
  getSchemaPath,
} from '@nestjs/swagger';

import { type CheckoutKind } from '../../db/schema';
import {
  type CheckoutRemovalState,
  type CheckoutSummary,
} from '../checkouts.service';

export type CheckoutWorktreeObservation =
  | {
      readonly state: 'observed';
      readonly path: string;
      readonly branch: string | null;
      readonly head: string | null;
      readonly locked: boolean;
      readonly prunable: boolean;
      readonly pathState: 'present';
    }
  | {
      readonly state: 'directory_missing';
      readonly path: string;
      readonly branch: string | null;
      readonly head: string | null;
      readonly locked: boolean;
      readonly prunable: boolean;
      readonly pathState: 'missing';
    }
  | { readonly state: 'permission_denied' }
  | { readonly state: 'git_registration_missing' }
  | {
      readonly state: 'unknown';
      readonly path?: string;
      readonly locked?: boolean;
      readonly prunable?: boolean;
      readonly pathState?: 'unknown';
    };

/** Owner metadata retained when live observation is unavailable or denied. */
export type CheckoutWorktreeOwnerMetadata = {
  readonly id: string;
  readonly repositoryId: string;
  readonly executorId: string;
  readonly path: string;
  readonly kind: CheckoutKind;
  readonly parentCheckoutId: string | null;
  readonly chatIds: ReadonlyArray<string>;
  readonly leaseChatId: string | null;
  readonly removalState: CheckoutRemovalState;
};

export type RegisteredCheckoutWorktreeEntry = {
  readonly kind: 'registered';
  readonly checkout: CheckoutWorktreeOwnerMetadata;
  readonly observation: CheckoutWorktreeObservation;
};

export type DiscoveredCheckoutWorktreeEntry = {
  readonly kind: 'discovered';
  readonly observation:
    | Extract<CheckoutWorktreeObservation, { readonly state: 'observed' }>
    | Extract<
        CheckoutWorktreeObservation,
        { readonly state: 'directory_missing' }
      >
    | {
        readonly state: 'unknown';
        readonly path: string;
        readonly locked: boolean;
        readonly prunable: boolean;
        readonly pathState: 'unknown';
      };
};

export type CheckoutWorktreeEntry =
  | RegisteredCheckoutWorktreeEntry
  | DiscoveredCheckoutWorktreeEntry;

export class CheckoutWorktreeOwnerMetadataResponse implements CheckoutWorktreeOwnerMetadata {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  repositoryId!: string;

  @ApiProperty()
  executorId!: string;

  @ApiProperty()
  path!: string;

  @ApiProperty({ enum: ['main', 'worktree'] })
  kind!: CheckoutKind;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  parentCheckoutId!: string | null;

  @ApiProperty({ type: [String] })
  chatIds!: Array<string>;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  leaseChatId!: string | null;

  @ApiProperty({
    enum: ['pending', 'unknown', 'incomplete'],
    nullable: true,
  })
  removalState!: CheckoutRemovalState;
}

export class CheckoutWorktreeObservedResponse {
  @ApiProperty({ enum: ['observed'] })
  state!: 'observed';

  @ApiProperty()
  path!: string;

  @ApiProperty({ type: String, nullable: true })
  branch!: string | null;

  @ApiProperty({ type: String, nullable: true })
  head!: string | null;

  @ApiProperty()
  locked!: boolean;

  @ApiProperty()
  prunable!: boolean;

  @ApiProperty({ enum: ['present'] })
  pathState!: 'present';
}

export class CheckoutWorktreeDirectoryMissingResponse {
  @ApiProperty({ enum: ['directory_missing'] })
  state!: 'directory_missing';

  @ApiProperty()
  path!: string;

  @ApiProperty({ type: String, nullable: true })
  branch!: string | null;

  @ApiProperty({ type: String, nullable: true })
  head!: string | null;

  @ApiProperty()
  locked!: boolean;

  @ApiProperty()
  prunable!: boolean;

  @ApiProperty({ enum: ['missing'] })
  pathState!: 'missing';
}

export class CheckoutWorktreePermissionDeniedResponse {
  @ApiProperty({ enum: ['permission_denied'] })
  state!: 'permission_denied';
}

export class CheckoutWorktreeRegistrationMissingResponse {
  @ApiProperty({ enum: ['git_registration_missing'] })
  state!: 'git_registration_missing';
}

export class CheckoutWorktreeUnknownResponse {
  @ApiProperty({ enum: ['unknown'] })
  state!: 'unknown';

  @ApiPropertyOptional()
  path?: string;

  @ApiPropertyOptional()
  locked?: boolean;

  @ApiPropertyOptional()
  prunable?: boolean;

  @ApiPropertyOptional({ enum: ['unknown'] })
  pathState?: 'unknown';
}

export class CheckoutWorktreeDiscoveredUnknownResponse {
  @ApiProperty({ enum: ['unknown'] })
  state!: 'unknown';

  @ApiProperty()
  path!: string;

  @ApiProperty()
  locked!: boolean;

  @ApiProperty()
  prunable!: boolean;

  @ApiProperty({ enum: ['unknown'] })
  pathState!: 'unknown';
}

export class RegisteredCheckoutWorktreeEntryResponse {
  @ApiProperty({ enum: ['registered'] })
  kind!: 'registered';

  @ApiProperty({ type: CheckoutWorktreeOwnerMetadataResponse })
  checkout!: CheckoutWorktreeOwnerMetadata;

  @ApiProperty({
    oneOf: [
      { $ref: getSchemaPath(CheckoutWorktreeObservedResponse) },
      { $ref: getSchemaPath(CheckoutWorktreeDirectoryMissingResponse) },
      { $ref: getSchemaPath(CheckoutWorktreePermissionDeniedResponse) },
      { $ref: getSchemaPath(CheckoutWorktreeRegistrationMissingResponse) },
      { $ref: getSchemaPath(CheckoutWorktreeUnknownResponse) },
    ],
    discriminator: {
      propertyName: 'state',
      mapping: {
        observed: getSchemaPath(CheckoutWorktreeObservedResponse),
        directory_missing: getSchemaPath(
          CheckoutWorktreeDirectoryMissingResponse,
        ),
        permission_denied: getSchemaPath(
          CheckoutWorktreePermissionDeniedResponse,
        ),
        git_registration_missing: getSchemaPath(
          CheckoutWorktreeRegistrationMissingResponse,
        ),
        unknown: getSchemaPath(CheckoutWorktreeUnknownResponse),
      },
    },
  })
  observation!: CheckoutWorktreeObservation;
}

export class DiscoveredCheckoutWorktreeEntryResponse {
  @ApiProperty({ enum: ['discovered'] })
  kind!: 'discovered';

  @ApiProperty({
    oneOf: [
      { $ref: getSchemaPath(CheckoutWorktreeObservedResponse) },
      { $ref: getSchemaPath(CheckoutWorktreeDirectoryMissingResponse) },
      { $ref: getSchemaPath(CheckoutWorktreeDiscoveredUnknownResponse) },
    ],
    discriminator: {
      propertyName: 'state',
      mapping: {
        observed: getSchemaPath(CheckoutWorktreeObservedResponse),
        directory_missing: getSchemaPath(
          CheckoutWorktreeDirectoryMissingResponse,
        ),
        unknown: getSchemaPath(CheckoutWorktreeDiscoveredUnknownResponse),
      },
    },
  })
  observation!: DiscoveredCheckoutWorktreeEntry['observation'];
}

@ApiExtraModels(
  CheckoutWorktreeOwnerMetadataResponse,
  CheckoutWorktreeObservedResponse,
  CheckoutWorktreeDirectoryMissingResponse,
  CheckoutWorktreePermissionDeniedResponse,
  CheckoutWorktreeRegistrationMissingResponse,
  CheckoutWorktreeUnknownResponse,
  CheckoutWorktreeDiscoveredUnknownResponse,
  RegisteredCheckoutWorktreeEntryResponse,
  DiscoveredCheckoutWorktreeEntryResponse,
)
export class CheckoutWorktreeTreeResponse {
  @ApiProperty({ type: RegisteredCheckoutWorktreeEntryResponse })
  main!: RegisteredCheckoutWorktreeEntry;

  @ApiProperty({
    type: 'array',
    items: {
      oneOf: [
        { $ref: getSchemaPath(RegisteredCheckoutWorktreeEntryResponse) },
        { $ref: getSchemaPath(DiscoveredCheckoutWorktreeEntryResponse) },
      ],
      discriminator: {
        propertyName: 'kind',
        mapping: {
          registered: getSchemaPath(RegisteredCheckoutWorktreeEntryResponse),
          discovered: getSchemaPath(DiscoveredCheckoutWorktreeEntryResponse),
        },
      },
    },
  })
  entries!: Array<CheckoutWorktreeEntry>;

  @ApiProperty()
  mainRoot!: string;

  @ApiProperty({ format: 'date-time' })
  observedAt!: string;

  @ApiProperty({ format: 'date-time' })
  expiresAt!: string;

  @ApiProperty()
  complete!: boolean;
}

export function registeredEntry(
  checkout: CheckoutSummary,
  observation: CheckoutWorktreeObservation,
): RegisteredCheckoutWorktreeEntry {
  return {
    kind: 'registered',
    checkout: {
      id: checkout.id,
      repositoryId: checkout.repositoryId,
      executorId: checkout.executorId,
      path: checkout.path,
      kind: checkout.kind,
      parentCheckoutId: checkout.parentCheckoutId,
      chatIds: [...checkout.chatIds],
      leaseChatId: checkout.leaseChatId,
      removalState: checkout.removalState,
    },
    observation,
  };
}

export function discoveredEntry(
  observation: DiscoveredCheckoutWorktreeEntry['observation'],
): DiscoveredCheckoutWorktreeEntry {
  return { kind: 'discovered', observation };
}
