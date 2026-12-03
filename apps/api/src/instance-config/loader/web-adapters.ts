import {
  type RawInstanceConfig,
  BUILT_IN_WEB_ADAPTER_NAMES,
  type WebAdapterConfig,
} from '../stead-config';
import {
  BUILT_IN_DEFAULTS,
  resolveBuiltInWebAdapters,
} from '../stead-config-defaults';
import {
  InstanceConfigError,
  WHOLE_VALUE_TOKEN_PATTERN,
} from '@workspace/config-interpolation';
import { compileRegexMatcher } from '../../tools/permissions/matcher';
import { parseRewriteTarget } from '../../tools/web-read/adapters/rewrite-target';
import {
  INTERPOLATION_TOKEN_SYNTAX,
  type LoaderContext,
  resolveInterpolatedWithSubstitutions,
} from './primitives';

export function resolveWebAdaptersConfig(
  raw: RawInstanceConfig | undefined,
  { env, credentials }: LoaderContext,
): ReadonlyArray<WebAdapterConfig> {
  const value = raw?.tools?.webAdapters;

  if (value === undefined) return BUILT_IN_DEFAULTS.tools.webAdapters;

  if (value === false) return [];

  const rewrites = Object.entries(value.rewrites ?? {}).map(([id, entry]) =>
    resolveRewriteEntry(id, entry),
  );

  const githubToken = resolveGithubToken(
    value.github?.token,
    'tools.webAdapters.github.token',
    { env, credentials },
  );

  const discourseHosts =
    value.discourse === undefined
      ? undefined
      : resolveWebAdapterHosts(
          value.discourse.hosts,
          'tools.webAdapters.discourse',
        );

  return [
    ...rewrites,
    ...resolveBuiltInWebAdapters({
      disabled: value.disabled,
      githubToken,
      discourseHosts,
    }),
  ];
}

function resolveRewriteEntry(
  id: string,
  value: { hosts: Array<string>; pathPattern?: string; target: string },
): WebAdapterConfig {
  const entryPath = `tools.webAdapters.rewrites.${id}`;
  assertAdapterFieldLiteral(id, entryPath);

  if (BUILT_IN_WEB_ADAPTER_NAMES.some((name) => name === id)) {
    throw new InstanceConfigError(`${entryPath}: key names a built-in adapter`);
  }

  const hosts = resolveWebAdapterHosts(value.hosts, entryPath);

  const pathPattern = resolveWebAdapterPathPattern(
    value.pathPattern,
    `${entryPath}.pathPattern`,
  );

  const target = resolveWebAdapterTarget(value.target, `${entryPath}.target`);

  if (pathPattern === undefined) {
    return { id, use: 'rewrite', hosts, target };
  }

  return { id, use: 'rewrite', hosts, pathPattern, target };
}

function resolveGithubToken(
  token: string | undefined,
  configPath: string,
  { env, credentials }: LoaderContext,
): string | undefined {
  if (token === undefined) return undefined;

  if (!WHOLE_VALUE_TOKEN_PATTERN.test(token)) {
    throw new InstanceConfigError(
      `${configPath}: must be a whole-value {env:}/{path:} token`,
    );
  }

  const result = resolveInterpolatedWithSubstitutions(token, configPath, env);
  const resolved = result.value.trim();

  if (resolved === '') {
    throw new InstanceConfigError(
      `${configPath}: must resolve to a nonblank string`,
    );
  }

  credentials.addSecret(result);

  return resolved;
}

function assertAdapterFieldLiteral(value: string, configPath: string): void {
  if (INTERPOLATION_TOKEN_SYNTAX.test(value)) {
    throw new InstanceConfigError(
      `${configPath}: interpolation syntax is not allowed`,
    );
  }
}

function resolveWebAdapterHosts(
  value: Array<string>,
  entryPath: string,
): Array<string> {
  for (const [index, host] of value.entries()) {
    const hostPath = `${entryPath}.hosts[${index}]`;
    assertAdapterFieldLiteral(host, hostPath);
    let canonicalHost = '';

    try {
      canonicalHost = new URL(`https://${host}`).hostname;
    } catch {
      // The shared error below names the operator field without echoing parser details.
    }

    if (host.endsWith('.') || canonicalHost !== host) {
      throw new InstanceConfigError(
        `${hostPath}: must be a canonical lowercase hostname without a port`,
      );
    }
  }

  return value;
}

function resolveWebAdapterPathPattern(
  value: string | undefined,
  configPath: string,
): string | undefined {
  if (value === undefined) return undefined;
  assertAdapterFieldLiteral(value, configPath);

  try {
    compileRegexMatcher(value, configPath);
  } catch (error) {
    throw new InstanceConfigError(
      error instanceof Error ? error.message : String(error),
    );
  }

  return value;
}

function resolveWebAdapterTarget(value: string, configPath: string): string {
  assertAdapterFieldLiteral(value, configPath);
  const parsedTarget = parseRewriteTarget(value);

  if ('error' in parsedTarget) {
    throw new InstanceConfigError(`${configPath}: ${parsedTarget.error}`);
  }

  return value;
}
