import type { Feature } from './features/feature';
import { knowledgeFeature } from './knowledge/knowledge.feature';
import { toolsFeature } from './tools/tools.feature';
import { webSearchFeature } from './tools/web-search.feature';

/** The built-in features. Their order is the advertised tool order. */
export const BUILT_IN_FEATURES: ReadonlyArray<Feature> = [
  toolsFeature,
  knowledgeFeature,
  webSearchFeature,
];
