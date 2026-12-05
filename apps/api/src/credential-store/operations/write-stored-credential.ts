import { randomUUID } from 'node:crypto';
import { pgErrorCode } from '../../db/pg-error';
import type {
  StoredCredentialKind,
  StoredCredentialService,
} from '../../db/schema';

import type { SealedPayload } from '../storage/credential-cipher';
import type {
  StoredCredentialRepository,
  StoredCredentialRow,
} from '../storage/stored-credential.repository';

type Row = StoredCredentialRow;

type WriteStoredCredentialInput = {
  readonly repository: Pick<
    StoredCredentialRepository,
    'insertInstallation' | 'findInstallationByName' | 'replacePayload'
  >;
  readonly name: string;
  readonly service: StoredCredentialService;
  readonly kind: StoredCredentialKind;
  readonly seal: (id: string) => SealedPayload & {
    readonly expiresAt: Date | null;
    readonly accountLabel: string | null;
  };
  readonly onKindMismatch: (row: NonNullable<Row>) => Error;
};

async function insertCredential(
  input: WriteStoredCredentialInput,
  id: string,
  payload: ReturnType<WriteStoredCredentialInput['seal']>,
): Promise<Row | undefined> {
  try {
    return await input.repository.insertInstallation({
      id,
      name: input.name,
      service: input.service,
      kind: input.kind,
      ...payload,
    });
  } catch (error) {
    if (pgErrorCode(error) !== '23505') throw error;

    return undefined;
  }
}

export async function writeStoredCredential(
  input: WriteStoredCredentialInput,
): Promise<Row | undefined> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await input.repository.findInstallationByName(input.name);

    if (
      current !== undefined &&
      (current.service !== input.service || current.kind !== input.kind)
    )
      throw input.onKindMismatch(current);

    const id = current?.id ?? randomUUID();
    const payload = input.seal(id);

    if (current === undefined) {
      const inserted = await insertCredential(input, id, payload);

      if (inserted !== undefined) return inserted;
      continue;
    }

    const replaced = await input.repository.replacePayload({
      id: current.id,
      expectedVersion: current.version,
      ...payload,
    });

    if (replaced !== undefined) return replaced;
  }

  return undefined;
}
