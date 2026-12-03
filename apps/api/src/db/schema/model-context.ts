import { pgEnum } from 'drizzle-orm/pg-core';

import { type UnknownRecord } from '@workspace/runtime-safety';

/**
 * A JSON Schema document used as a tool's input schema. Accepted as-is from
 * external sources (D2: "accepted as the source ships it"). Distinct from
 * `z.ZodType` which is the code-authored schema form.
 */
export type JsonSchemaDocument = UnknownRecord;

export type ModelToolDeclaration = {
  id: string;
  description: string;
  inputSchema: JsonSchemaDocument;
};

export const modelContextPromptSource = pgEnum('model_context_prompt_source', [
  'project_default',
  'model_override',
]);

/**
 * Minimal availability record per successfully committed turn: sorted tool
 * ids and their available/unavailable state. Contains no schema, description,
 * template, hash, endpoint, or failure detail.
 *
 * Written only in successful-turn finalization, not during claim or receipt
 * preparation. Empty observed state is `[]`; absence means no committed
 * observation. Owner-scoped via the run's chat ownership.
 */
export type TurnToolAvailabilityEntry = {
  id: string;
  state: 'available' | 'unavailable';
};
