// Entry for instance-config: the web adapter point and the settings the loader
// parses. It imports no adapter implementation, so loading the configuration
// does not load the adapters.
export {
  type WebAdapterDefinition,
  type WebAdapterSettings,
  webAdapterDefinitions,
} from './adapters/point';

export { DEFAULT_DISCOURSE_HOSTS } from './adapters/discourse/hosts';

export { parseRewriteTarget } from './adapters/rewrite-target';
