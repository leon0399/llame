import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { PROMPT_SECTION_POINT } from '../prompts/prompt-section';
import { TOOL_POINT } from './registry';
import { webSearchPromptSection } from './web-search/catalog';
import { webSearchTool } from './web-search/tool';

export const webSearchFeature = defineFeature({
  id: 'web-search',
  contributes: [
    contribute(TOOL_POINT, webSearchTool),
    contribute(PROMPT_SECTION_POINT, webSearchPromptSection),
  ],
});
