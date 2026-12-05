import { unknownSchemeResult } from '../sdk';
import {
  contribute,
  defineFeature,
  LOCATOR_IDENTITY_POINT,
  LOCATOR_READER_POINT,
} from '../sdk';

import { MEDIA_LOCATOR_IDENTITY } from './media-locator';
import { executeMediaRead } from './reading/media-read';

/** `media://`: the owner's stored images and PDFs, read through `read`. */
export const mediaFeature = defineFeature({
  id: 'media',
  dependsOn: ['tools'],
  contributes: [
    contribute(LOCATOR_IDENTITY_POINT, MEDIA_LOCATOR_IDENTITY),
    contribute(LOCATOR_READER_POINT, {
      identity: MEDIA_LOCATOR_IDENTITY,
      read: ({ media, abortSignal }, call) =>
        media === undefined
          ? Promise.resolve(unknownSchemeResult())
          : executeMediaRead(
              media,
              call.operation,
              call.input.path,
              abortSignal,
            ),
    }),
  ],
});
