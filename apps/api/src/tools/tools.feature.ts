import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { MACHINE_LOCATOR_IDENTITY } from '../locators/machine-locator';
import { ARTIFACT_LOCATOR_IDENTITY } from './artifact-locator';
import { bashTool } from './bash';
import { nativeGrepTool } from './grep';
import {
  LOCATOR_READERS,
  nativeEditTool,
  nativeReadTool,
  nativeWriteTool,
} from './native-files';
import { LOCATOR_IDENTITY_POINT } from '../locators/locator-identity';
import { LOCATOR_READER_POINT } from './locator-reader';
import { TOOL_POINT } from './registry';
import { searchConversationsTool } from './search-conversations';
import { stopTool } from './stop';
import { waitTool } from './wait';
import { enterWorkspaceTool, exitWorkspaceTool } from './workspace';

/**
 * The native tools, with chat recall and the locator grammars `read` accepts
 * on a Machine or an artifact; web search, Knowledge, and web reads are
 * theirs, and each adds its own scheme.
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
    ...[MACHINE_LOCATOR_IDENTITY, ARTIFACT_LOCATOR_IDENTITY].map((identity) =>
      contribute(LOCATOR_IDENTITY_POINT, identity),
    ),
    ...LOCATOR_READERS.map((reader) =>
      contribute(LOCATOR_READER_POINT, reader),
    ),
  ],
});
