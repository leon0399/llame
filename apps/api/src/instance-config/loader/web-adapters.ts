import {
  type RawInstanceConfig,
  type RawRewriteDeclaration,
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
import { isRecord, type UnknownRecord } from '@workspace/runtime-safety';
import { compileRegexMatcher } from '../../tools/permissions/matcher';
import { parseRewriteTarget } from '../../tools/web-read/adapters/rewrite-target';
import {
  INTERPOLATION_TOKEN_SYNTAX,
  type LoaderContext,
  resolveInterpolatedWithSubstitutions,
} from './primitives';

export function resolveWebAdaptersConfig(
  raw: RawInstanceConfig | undefined,
  ctx: LoaderContext,
): ReadonlyArray<WebAdapterConfig> {
  const value = raw?.tools?.webAdapters;

  if (value === undefined) return BUILT_IN_DEFAULTS.tools.webAdapters;

  if (value === false) return [];

  const { github, discourse } = value;
  const entries = Object.entries(value);

  // Only a declaration carries `use`: the schema and `assertWebAdapterNames`
  // reject it on a built-in name.
  const declared = entries.flatMap(([name, entry]) =>
    isRecord(entry) && 'use' in entry ? [resolveRewriteEntry(name, entry)] : [],
  );

  return [
    ...declared,
    ...resolveBuiltInWebAdapters({
      disabled: entries
        .filter(([, entry]) => entry === false)
        .map(([name]) => name),
      githubToken: isRecord(github)
        ? resolveGithubToken(
            github.token,
            'tools.webAdapters.github.token',
            ctx,
          )
        : undefined,
      discourseHosts:
        isRecord(discourse) && discourse.hosts !== undefined
          ? resolveWebAdapterHosts(
              discourse.hosts,
              'tools.webAdapters.discourse',
            )
          : undefined,
    }),
  ];
}

const BUILT_IN_WEB_ADAPTER_NAME_SET: ReadonlySet<string> = new Set(
  BUILT_IN_WEB_ADAPTER_NAMES,
);

/**
 * Runs before schema validation, which can only say "must be boolean" for a
 * built-in name that carries `use` and "must be object" for a name that is
 * not built in. Neither tells the operator that the name is the problem.
 */
export function assertWebAdapterNames(raw: UnknownRecord): void {
  const tools = raw.tools;
  const adapters = isRecord(tools) ? tools.webAdapters : undefined;

  if (!isRecord(adapters)) return;

  for (const [name, entry] of Object.entries(adapters)) {
    const configPath = `tools.webAdapters.${name}`;

    if (BUILT_IN_WEB_ADAPTER_NAME_SET.has(name)) {
      if (isRecord(entry) && Object.hasOwn(entry, 'use')) {
        throw new InstanceConfigError(
          `${configPath}: ${name} is a built-in adapter name and takes no use; declare your adapter under another name`,
        );
      }
    } else if (!isRecord(entry)) {
      throw new InstanceConfigError(
        `${configPath}: ${name} is not a built-in adapter name; declare an adapter with an object that sets use to "rewrite"`,
      );
    }
  }
}

function resolveRewriteEntry(
  id: string,
  value: RawRewriteDeclaration,
): WebAdapterConfig {
  const entryPath = `tools.webAdapters.${id}`;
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
