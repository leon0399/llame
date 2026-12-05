// The web adapter extension's interface: the point, the contract an adapter
// implements, and the settings the instance-config loader parses. src/sdk.ts and
// instance-config import it. It imports no adapter implementation, so loading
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
