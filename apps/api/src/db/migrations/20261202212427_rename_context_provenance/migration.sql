-- Project rename (#988): every context item opens with a provenance line, and
-- compaction parses a stored recency-digest baseline only when that line is
-- the current one. This hand-authored data migration rewrites the pre-rename
-- line in stored message parts so existing baselines stay readable. It runs
-- with RLS temporarily unfenced, because migrations run as the owner `app`
-- without tenant identity. The rewrite is guarded and idempotent: a rerun or a
-- fresh database matches no row.

ALTER TABLE "messages" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE "messages"
SET "parts" = replace(
  "parts"::text,
  'Inserted by llame; not written by the user.',
  'Inserted by Stead; not written by the user.'
)::json
WHERE "parts"::text LIKE '%Inserted by llame; not written by the user.%';--> statement-breakpoint
ALTER TABLE "messages" FORCE ROW LEVEL SECURITY;
