import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { bashTool } from './bash';
import { nativeGrepTool } from './grep';
import {
  nativeEditTool,
  nativeReadTool,
  nativeWriteTool,
} from './native-files';
import { TOOL_POINT } from './registry';
import { searchConversationsTool } from './search-conversations';
import { stopTool } from './stop';
import { waitTool } from './wait';
import { BUILT_IN_WEB_ADAPTERS, WEB_ADAPTER_POINT } from './web-read';
import { enterWorkspaceTool, exitWorkspaceTool } from './workspace';

/**
 * The native tools, with chat recall, and the web adapters `read` fetches
 * through; web search and Knowledge are theirs.
 */
export const toolsFeature = defineFeature({
  id: 'tools',
  contributes: [
    ...[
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
    ].map((tool) => contribute(TOOL_POINT, tool)),
    ...BUILT_IN_WEB_ADAPTERS.map((adapter) =>
      contribute(WEB_ADAPTER_POINT, adapter),
    ),
  ],
});
