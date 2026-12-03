import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { LOCATOR_IDENTITY_POINT } from '../tools/locator-identity';
import { TOOL_POINT } from '../tools/registry';
import { knowledgeSearchTool } from './knowledge-tools';
import { KNOWLEDGE_LOCATOR_IDENTITY } from './knowledge-locator';

export const knowledgeFeature = defineFeature({
  id: 'knowledge',
  contributes: [
    contribute(TOOL_POINT, knowledgeSearchTool),
    contribute(LOCATOR_IDENTITY_POINT, KNOWLEDGE_LOCATOR_IDENTITY),
  ],
});
