import { beforeAll } from 'vitest';

import type { Feature } from '../features/feature';
import { installFeatures } from '../features/registry';

// Vitest setup file: every test file gets the built-ins its process entry
// would install, so no test silently runs without tools. The features load in
// beforeAll, after the test file's imports, so a file that mocks a module
// (`vi.mock('node:fs')`) still reaches the tool code that imports it.
beforeAll(async () => {
  const builtIns: { readonly BUILT_IN_FEATURES: ReadonlyArray<Feature> } =
    await import('../features.js');

  installFeatures(builtIns.BUILT_IN_FEATURES);
});
