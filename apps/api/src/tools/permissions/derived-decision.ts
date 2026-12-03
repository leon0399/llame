import type { PermissionDecision } from '../../db/schema';

/**
 * redirect hops, announced alternates, `.md` suffixes, `llms.txt` candidates,
 * adapter targets, resolved addresses, canonical Workspace entry paths, the
 * main clone a worktree entry inspects, and the worktree directory it computes.
 * Server-chosen locators are admitted independently before their request
 * (design D3).
 */
export type DerivedLocatorKind =
  | 'hop'
  | 'alternate'
  | 'suffix'
  | 'llms-txt'
  | 'adapter'
  | 'address'
  | 'canonical'
  | 'main_clone'
  | 'copy_source'
  | 'worktree_directory'
  | 'grep-file';

/** One derived locator's admission, handed to the trusted run loop beside the
 *  call decision; never model-visible. */
export type DerivedDecision = {
  readonly kind: DerivedLocatorKind;
  readonly url: string;
  readonly decision: PermissionDecision;
  /** `grep-file` only: how many candidate files the `read` group refused. */
  readonly count?: number;
};

/**
 * A {@link DerivedDecision} as run execution records it beside the call
 * decision: the decision plus the kind of locator it judged, so stored
 * provenance tells a refused hop from a refused `llms.txt` candidate or
 * canonical Workspace path. The locator itself is never recorded — a hop,
 * address, or canonical path is server- or host-derived text.
 */
export type DerivedDecisionRecord = PermissionDecision & {
  readonly kind: DerivedLocatorKind;
  /** `grep-file` only: the refused-file count the one record stands for. */
  readonly count?: number;
};

/** Every kind, exhaustive by construction so the guard below and the type
 * above cannot drift apart. */
const KIND_NAMES: Readonly<Record<DerivedLocatorKind, true>> = {
  hop: true,
  alternate: true,
  suffix: true,
  'llms-txt': true,
  adapter: true,
  address: true,
  canonical: true,
  main_clone: true,
  copy_source: true,
  worktree_directory: true,
  'grep-file': true,
};

/** Whether a stored provenance record names a kind this build knows: stored
 *  jsonb is untrusted on the way back in. */
export function isDerivedLocatorKind(
  value: unknown,
): value is DerivedLocatorKind {
  return typeof value === 'string' && Object.hasOwn(KIND_NAMES, value);
}
