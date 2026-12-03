import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { TOOL_POINT } from './registry';
import { webSearchTool } from './web-search/tool';

export const webSearchFeature = defineFeature({
  id: 'web-search',
  contributes: [contribute(TOOL_POINT, webSearchTool)],
});
