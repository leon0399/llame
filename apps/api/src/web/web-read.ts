// Entry for code outside web/. Web-internal code imports its own files directly.
export type { WebAdapterIo } from './adapters/contract';

export {
  BUILT_IN_WEB_ADAPTERS,
  DEFAULT_DISCOURSE_HOSTS,
} from './adapters/definitions';

export {
  type WebAdapterDefinition,
  type WebAdapterSettings,
  webAdapterDefinitions,
} from './adapters/point';

export { parseRewriteTarget } from './adapters/rewrite-target';

export { createAddressAdmission, createDerivedAdmission } from './admission';

export type {
  WebFetchFailure,
  WebRequestInit,
  WebResponse,
} from './http-client';

export { parseWebLocator } from './locator';
