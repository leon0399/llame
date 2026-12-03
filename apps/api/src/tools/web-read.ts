// Entry for code outside tools/. Tools-internal code imports tools/web-read/* directly.
export type { WebAdapterIo } from './web-read/adapters/contract';

export { parseRewriteTarget } from './web-read/adapters/rewrite-target';

export {
  createAddressAdmission,
  createDerivedAdmission,
  isDerivedLocatorKind,
  type DerivedDecision,
  type DerivedDecisionRecord,
} from './web-read/admission';

export type {
  WebFetchFailure,
  WebRequestInit,
  WebResponse,
} from './web-read/http-client';

export {
  parseWebLocator,
  splitWebSelector,
  stripFragment,
} from './web-read/locator';
