import {
  contribute,
  defineFeature,
  LOCATOR_IDENTITY_POINT,
  LOCATOR_READER_POINT,
  WEB_ADAPTER_POINT,
} from '../sdk';
import { BUILT_IN_WEB_ADAPTERS } from './adapters/definitions';

import { executeWebRead } from './execute';
import { WEB_LOCATOR_IDENTITY } from './locator';

/**
 * The `http(s)://` grammar `read` accepts and the adapters it fetches through.
 * Without this feature `read` refuses those schemes as unknown.
 */
export const webFeature = defineFeature({
  id: 'web',
  dependsOn: ['tools'],
  contributes: [
    contribute(LOCATOR_IDENTITY_POINT, WEB_LOCATOR_IDENTITY),
    contribute(LOCATOR_READER_POINT, {
      identity: WEB_LOCATOR_IDENTITY,
      // The lower-cased scheme selects this reader; it re-parses the submitted
      // text, which policy matched, and requests its canonical form.
      read: (context, call) => executeWebRead(context, call),
    }),
    ...BUILT_IN_WEB_ADAPTERS.map((adapter) =>
      contribute(WEB_ADAPTER_POINT, adapter),
    ),
  ],
});
