import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { LOCATOR_IDENTITY_POINT } from '../locators/locator-identity';
import { LOCATOR_READER_POINT } from '../tools/locator-reader';
import { TOOL_POINT } from '../tools/registry';
import { knowledgeSearchTool } from './knowledge-tools';
import { KNOWLEDGE_LOCATOR_IDENTITY } from './knowledge-locator';
import { executeKnowledge } from './reading/knowledge-reader';

export const knowledgeFeature = defineFeature({
  id: 'knowledge',
  dependsOn: ['tools'],
  contributes: [
    contribute(TOOL_POINT, knowledgeSearchTool),
    contribute(LOCATOR_IDENTITY_POINT, KNOWLEDGE_LOCATOR_IDENTITY),
    contribute(LOCATOR_READER_POINT, {
      identity: KNOWLEDGE_LOCATOR_IDENTITY,
      read: executeKnowledge,
    }),
  ],
});
