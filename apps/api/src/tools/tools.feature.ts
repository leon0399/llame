import { CHAT_LOCATOR_IDENTITY } from '../chats/chat-locator';
import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { JOB_LOCATOR_IDENTITY } from '../jobs/job-locator';
import { MACHINE_LOCATOR_IDENTITY } from '../machines/machine-locator';
import { MEDIA_LOCATOR_IDENTITY } from '../media/media-locator';
import { PROJECT_LOCATOR_IDENTITY } from '../projects/project-locator';
import { SKILL_LOCATOR_IDENTITY } from '../skills/skill-locator';
import { SSH_LOCATOR_IDENTITY } from '../ssh/ssh-locator';
import { ARTIFACT_LOCATOR_IDENTITY } from './artifact-locator';
import { bashTool } from './bash';
import { nativeGrepTool } from './grep';
import {
  LOCATOR_READERS,
  nativeEditTool,
  nativeReadTool,
  nativeWriteTool,
} from './native-files';
import { LOCATOR_IDENTITY_POINT } from './locator-identity';
import { LOCATOR_READER_POINT } from './locator-reader';
import { TOOL_POINT } from './registry';
import { searchConversationsTool } from './search-conversations';
import { stopTool } from './stop';
import { waitTool } from './wait';
import {
  BUILT_IN_WEB_ADAPTERS,
  WEB_ADAPTER_POINT,
  WEB_LOCATOR_IDENTITY,
} from './web-read';
import { enterWorkspaceTool, exitWorkspaceTool } from './workspace';

/**
 * The native tools, with chat recall, the locator grammars `read` accepts,
 * and the web adapters it fetches through; web search and Knowledge are
 * theirs, and the Knowledge feature adds its own scheme.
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
    ...[
      MACHINE_LOCATOR_IDENTITY,
      SKILL_LOCATOR_IDENTITY,
      MEDIA_LOCATOR_IDENTITY,
      JOB_LOCATOR_IDENTITY,
      PROJECT_LOCATOR_IDENTITY,
      ARTIFACT_LOCATOR_IDENTITY,
      CHAT_LOCATOR_IDENTITY,
      SSH_LOCATOR_IDENTITY,
      WEB_LOCATOR_IDENTITY,
    ].map((identity) => contribute(LOCATOR_IDENTITY_POINT, identity)),
    ...LOCATOR_READERS.map((reader) =>
      contribute(LOCATOR_READER_POINT, reader),
    ),
    ...BUILT_IN_WEB_ADAPTERS.map((adapter) =>
      contribute(WEB_ADAPTER_POINT, adapter),
    ),
  ],
});
