import { canonicalJson, hashWithDomain } from '../../canonical-json';
import type { ModelToolDeclaration } from '../../db/schema';

/**
 * The identity of a boundary summary's request prefix: the exact system prompt
 * and tool declarations it would send. A resumed summary compares this against
 * the fingerprint its suspension stored, because a wake attempt rebuilds both
 * from current configuration — substituting either would summarize under a
 * prefix the original answer never rendered.
 */
export function compactionSummaryPrefixFingerprint(input: {
  system: string;
  toolDeclarations: ReadonlyArray<ModelToolDeclaration>;
}): string {
  return hashWithDomain(
    // Frozen pre-rename domain tag: stored hashes depend on it.
    'llame:compaction:summary-prefix:v1',
    canonicalJson({
      system: input.system,
      toolDeclarations: input.toolDeclarations,
    }),
  );
}
