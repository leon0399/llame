import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { LOCATOR_IDENTITY_POINT } from '../locators/locator-identity';
import {
  LOCATOR_READER_POINT,
  unknownSchemeResult,
} from '../tools/locator-reader';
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
