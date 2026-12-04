import type { WebAdapterConfig } from '../../instance-config/stead-config';
import type { WebAdapter } from './contract';
import { webAdapterDefinitions } from './point';
import { createRewriteAdapter } from './rewrite';

/** Builds configured adapters while preserving operator order. */
export function createWebAdapters(
  configs: ReadonlyArray<WebAdapterConfig>,
): ReadonlyArray<WebAdapter> {
  return configs.map((config) => createAdapter(config));
}

function createAdapter(config: WebAdapterConfig): WebAdapter {
  if (config.use === 'rewrite') return createRewriteAdapter(config);

  const definition = webAdapterDefinitions().find(
    (candidate) => candidate.name === config.use,
  );

  if (definition === undefined) {
    throw new Error(`no web adapter definition for "${config.use}"`);
  }

  return definition.create(config);
}
