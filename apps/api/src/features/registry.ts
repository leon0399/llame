import { type ExtensionPoint, allDefinedPoints } from './extension-point';
import type { Feature } from './feature';

let installed = false;

/**
 * Installs the features once, before Nest initializes: validates duplicate
 * feature ids and unknown dependencies, stages every contribution in feature
 * order, runs each point's own validation, then freezes. A failed install
 * leaves nothing installed. `contributionsTo` reads what this stored, never an
 * import-time constant, so a module that tool code imports can read a point
 * without a load-order cycle.
 */
export function installFeatures(features: ReadonlyArray<Feature>): void {
  if (installed) {
    throw new Error('Features are already installed; install them once.');
  }

  const featureIds = new Set<string>();

  for (const feature of features) {
    if (featureIds.has(feature.id)) {
      throw new Error(`Feature install failed: duplicate id "${feature.id}".`);
    }

    featureIds.add(feature.id);
  }

  for (const feature of features) {
    for (const dependency of feature.dependsOn ?? []) {
      if (!featureIds.has(dependency)) {
        throw new Error(
          `Feature install failed: "${feature.id}" depends on unknown feature "${dependency}".`,
        );
      }
    }
  }

  const points = allDefinedPoints();

  try {
    for (const feature of features) {
      for (const contribution of feature.contributes) {
        contribution.stage();
      }
    }

    for (const point of points) point.validate();
  } catch (error) {
    for (const point of points) point.discard();

    throw error;
  }

  for (const point of points) point.freeze();

  installed = true;
}

/** Everything contributed to a point, in feature order, then declaration order. */
export function contributionsTo<T>(point: ExtensionPoint<T>): ReadonlyArray<T> {
  return point.read();
}
