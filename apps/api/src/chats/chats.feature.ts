import {
  contribute,
  defineFeature,
  LOCATOR_IDENTITY_POINT,
  LOCATOR_READER_POINT,
} from '../sdk';
import { readChatResource } from '../tools/chat-read';

import { CHAT_LOCATOR_IDENTITY } from './chat-locator';

/** `chat://`: the owner's own Chats, read through `read`. */
export const chatsFeature = defineFeature({
  id: 'chats',
  dependsOn: ['tools'],
  contributes: [
    contribute(LOCATOR_IDENTITY_POINT, CHAT_LOCATOR_IDENTITY),
    contribute(LOCATOR_READER_POINT, {
      identity: CHAT_LOCATOR_IDENTITY,
      read: (context, call) =>
        readChatResource(context, call.operation, call.input.path),
    }),
  ],
});
