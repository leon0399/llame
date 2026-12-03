import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { TOOL_POINT } from '../tools/registry';
import { knowledgeSearchTool } from './knowledge-tools';

export const knowledgeFeature = defineFeature({
  id: 'knowledge',
  contributes: [contribute(TOOL_POINT, knowledgeSearchTool)],
});
