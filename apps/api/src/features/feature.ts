import type { Tool } from '../tools/types';

/**
 * One capability module's contribution to the harness. Each module that owns
 * built-ins exports one feature from one root file; the entry layer lists them
 * in `src/features.ts`. A later family of contributions adds its member here
 * when its step lands.
 */
export interface Feature {
  readonly id: string;
  /** Tools the module owns. Their order is the advertised order. */
  readonly tools?: ReadonlyArray<Tool>;
}

export function defineFeature(feature: Feature): Feature {
  return feature;
}
