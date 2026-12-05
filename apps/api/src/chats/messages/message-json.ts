import { sql, type SQL } from 'drizzle-orm';

/** Stored JSON permits escapes that PostgreSQL text and jsonb cannot represent. */
export function messageJsonb(value: SQL): SQL {
  // Select safe text before casting, including during planner constant folding.
  return sql`(CASE
    WHEN pg_input_is_valid((${value})::text, 'jsonb')
    THEN (${value})::text
    ELSE 'null'::text
  END)::jsonb`;
}
