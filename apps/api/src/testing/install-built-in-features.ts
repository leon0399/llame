import { BUILT_IN_FEATURES } from '../features';
import { installFeatures } from '../features/registry';

// Vitest setup file: every test file gets the built-ins its process entry
// would install, so no test silently runs without tools.
installFeatures(BUILT_IN_FEATURES);
