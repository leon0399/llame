import { defineFeature } from '../features/feature';
import { webSearchTool } from './web-search/tool';

export const webSearchFeature = defineFeature({
  id: 'web-search',
  tools: [webSearchTool],
});
