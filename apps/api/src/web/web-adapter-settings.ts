// Entry for instance-config and src/sdk.ts: the web adapter point and the
// settings the loader parses. It imports no adapter implementation, so loading
// the configuration does not load the adapters.
export {
  WEB_ADAPTER_POINT,
  type WebAdapterDefinition,
  type WebAdapterSettings,
  webAdapterDefinitions,
} from './adapters/point';

export type {
  WebAdapter,
  WebAdapterIo,
  WebAdapterOutcome,
} from './adapters/contract';

export { DEFAULT_DISCOURSE_HOSTS } from './adapters/discourse/hosts';

export { parseRewriteTarget } from './adapters/rewrite-target';
