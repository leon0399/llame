import type { Sql } from 'postgres';

export const RECENCY_DIGEST_UPGRADE_WITNESS =
  'app.recency_digest_upgrade_witness';

const WITNESS_VALUE = 'v1';

export async function establishFreshRecencyDigestWitness(
  connection: Sql,
): Promise<boolean> {
  const [catalog] = await connection<Array<{ table_name: string | null }>>`
    select to_regclass('chats')::text as table_name
  `;

  if (catalog?.table_name !== null && catalog?.table_name !== undefined)
    return false;
  await setWitness(connection);

  return true;
}

export async function setWitness(connection: Sql): Promise<void> {
  await connection`select set_config(${RECENCY_DIGEST_UPGRADE_WITNESS}, ${WITNESS_VALUE}, true)`;

  const [witness] = await connection<Array<{ value: string | null }>>`
    select current_setting(${RECENCY_DIGEST_UPGRADE_WITNESS}, true) as value
  `;

  if (witness?.value !== WITNESS_VALUE)
    throw new Error('Digest migration witness could not be established');
}
