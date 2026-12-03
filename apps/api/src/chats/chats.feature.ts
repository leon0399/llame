import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { readChatResource } from '../tools/chat-read';
import { LOCATOR_IDENTITY_POINT } from '../locators/locator-identity';
import { LOCATOR_READER_POINT } from '../tools/locator-reader';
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
