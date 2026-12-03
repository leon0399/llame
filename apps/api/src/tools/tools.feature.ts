import { defineFeature } from '../features/feature';
import { bashTool } from './bash';
import { nativeGrepTool } from './grep';
import {
  nativeEditTool,
  nativeReadTool,
  nativeWriteTool,
} from './native-files';
import { searchConversationsTool } from './search-conversations';
import { stopTool } from './stop';
import { waitTool } from './wait';
import { enterWorkspaceTool, exitWorkspaceTool } from './workspace';

/** The native tools, with chat recall; web search and Knowledge are theirs. */
export const toolsFeature = defineFeature({
  id: 'tools',
  tools: [
    nativeReadTool,
    nativeEditTool,
    nativeWriteTool,
    nativeGrepTool,
    bashTool,
    stopTool,
    waitTool,
    enterWorkspaceTool,
    exitWorkspaceTool,
    searchConversationsTool,
  ],
});
