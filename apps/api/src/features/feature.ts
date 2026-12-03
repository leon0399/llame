import type { Contribution } from './extension-point';

/**
 * One capability module's contribution to the harness: the values it adds to
 * extension points other code defined. Each module exports one feature from
 * one root file; the entry layer lists them in `src/features.ts`.
 */
export interface Feature {
  readonly id: string;
  /** Feature ids that must be installed alongside this one. */
  readonly dependsOn?: ReadonlyArray<string>;
  /** Contributions keep this order within the feature. */
  readonly contributes: ReadonlyArray<Contribution>;
}

export function defineFeature(feature: Feature): Feature {
  return feature;
}
