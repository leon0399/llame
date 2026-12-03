import { defineFeature } from '../features/feature';
import { knowledgeSearchTool } from './knowledge-tools';

export const knowledgeFeature = defineFeature({
  id: 'knowledge',
  tools: [knowledgeSearchTool],
});
