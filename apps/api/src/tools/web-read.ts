// Entry for code outside tools/. Tools-internal code imports tools/web-read/* directly.
export type { WebAdapterIo } from './web-read/adapters/contract';

export {
  BUILT_IN_WEB_ADAPTERS,
  DEFAULT_DISCOURSE_HOSTS,
} from './web-read/adapters/definitions';

export {
  WEB_ADAPTER_POINT,
  type WebAdapterDefinition,
  type WebAdapterSettings,
  webAdapterDefinitions,
} from './web-read/adapters/point';

export { parseRewriteTarget } from './web-read/adapters/rewrite-target';

export {
  createAddressAdmission,
  createDerivedAdmission,
} from './web-read/admission';

export type {
  WebFetchFailure,
  WebRequestInit,
  WebResponse,
} from './web-read/http-client';

export { parseWebLocator, WEB_LOCATOR_IDENTITY } from './web-read/locator';
