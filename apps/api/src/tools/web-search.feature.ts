import {
  contribute,
  defineFeature,
  PROMPT_SECTION_POINT,
  TOOL_POINT,
} from '../sdk';
import { webSearchPromptSection } from './web-search/catalog';
import { webSearchTool } from './web-search/tool';

export const webSearchFeature = defineFeature({
  id: 'web-search',
  contributes: [
    contribute(TOOL_POINT, webSearchTool),
    contribute(PROMPT_SECTION_POINT, webSearchPromptSection),
  ],
});
