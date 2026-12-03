import {
  type McpRemoteServerConfig,
  type McpServerConfig,
  type McpStdioServerConfig,
  type RawInstanceConfig,
  type RawMcpServerEntry,
} from '../stead-config';
import {
  InstanceConfigError,
  InterpolationError,
  interpolateStringWithSubstitutions,
  type InterpolationResult,
} from '@workspace/config-interpolation';
import { createMcpToolId } from '@workspace/mcp-workspace';
import { credentialHeaderValues } from '@workspace/runtime-safety';
import { type LoaderContext, asciiCaseFold } from './primitives';

const TRANSPORT_OWNED_MCP_HEADERS = new Set([
  'accept',
  'content-type',
  'mcp-protocol-version',
  'mcp-session-id',
  'last-event-id',
]);

function assertRemoteMcpUrl(urlPath: string, value: string): void {
  let parsedUrl: URL;

  try {
    parsedUrl = new URL(value);
  } catch {
    throw new InstanceConfigError(
      `${urlPath}: must be an absolute http or https URL without userinfo`,
    );
  }

  if (
    (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
    parsedUrl.username !== '' ||
    parsedUrl.password !== ''
  ) {
    throw new InstanceConfigError(
      `${urlPath}: must be an absolute http or https URL without userinfo`,
    );
  }
}

/**
 * Resolves a remote entry. Its protected values are what the `{env:…}` /
 * `{path:…}` tokens in `url` and `headers` resolved to, plus the whole value
 * of every credential header (`Authorization`, `Proxy-Authorization`,
 * `Cookie`) even when written literally. Other literal header text, such as
 * `X-MCP-Readonly: true`, is not protected.
 */
function resolveRemoteMcpServer(
  serverPath: string,
  entry: Extract<RawMcpServerEntry, { type: 'http' | 'streamable-http' }>,
  { env, credentials }: LoaderContext,
): McpRemoteServerConfig {
  const urlPath = `${serverPath}.url`;
  const urlResult = resolvePrivateMcpValue(entry.url, urlPath, env);
  const resolvedUrl = urlResult.value;
  assertRemoteMcpUrl(urlPath, resolvedUrl);
  const protectedValues = urlResult.substituted.map((token) => token.value);

  const headers = resolveMcpHeaders(
    serverPath,
    entry.headers,
    protectedValues,
    { env, credentials },
  );

  const remoteConfig: McpRemoteServerConfig = {
    type: 'streamable-http',
    url: resolvedUrl,
  };

  if (headers !== undefined) {
    remoteConfig.headers = headers;
    protectedValues.push(...credentialHeaderValues(headers));
  }

  if (protectedValues.length > 0) {
    remoteConfig.protectedValues = Object.freeze([...new Set(protectedValues)]);
  }

  return remoteConfig;
}

export function resolveMcpServers(
  raw: RawInstanceConfig | undefined,
  { env, credentials }: LoaderContext,
) {
  const entries = raw?.mcpServers ?? {};
  const resolved: Record<string, McpServerConfig> = {};

  for (const [serverId, entry] of Object.entries(entries)) {
    const serverPath = `mcpServers.${serverId}`;
    const serverProbe = createMcpToolId(serverId, 'x');

    if (!serverProbe.success) {
      throw new InstanceConfigError(`${serverPath}: invalid server name`);
    }

    resolved[serverId] =
      entry.type === 'stdio'
        ? resolveStdioServer(serverPath, entry, { env, credentials })
        : resolveRemoteMcpServer(serverPath, entry, { env, credentials });
  }

  return resolved;
}

/**
 * Resolves a private MCP string and reports what its tokens resolved to, so a
 * caller can treat exactly those segments as secrets. Interpolating is how an
 * operator declares a value sensitive; literal text is never protected.
 */
function resolvePrivateMcpValue(
  raw: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
): InterpolationResult {
  try {
    return interpolateStringWithSubstitutions(raw, env);
  } catch (error) {
    if (error instanceof InterpolationError) {
      // Value-free on purpose: the message must not carry a resolved or
      // partially resolved secret into an operator log.
      throw new InstanceConfigError(`${configPath}: interpolation failed`);
    }

    throw error;
  }
}

/**
 * Resolves a local stdio entry.
 *
 * Every `{env:…}` / `{path:…}` token across `command`, `args`, and `env`
 * contributes its resolved value to `protectedValues`; literal text never does.
 * Only the `env` values also contribute to the configured credential set.
 */
function resolveStdioServer(
  serverPath: string,
  entry: Extract<RawMcpServerEntry, { type: 'stdio' }>,
  { env, credentials }: LoaderContext,
): McpStdioServerConfig {
  const protectedValues: Array<string> = [];

  const read = (raw: string, configPath: string, collect: boolean) => {
    const result = resolvePrivateMcpValue(raw, configPath, env);
    protectedValues.push(...result.substituted.map((token) => token.value));

    if (collect) credentials.addSubstitutions(result);

    return result.value;
  };

  // Shape is already guaranteed: `assertValidRaw` ran the closed schema over
  // this entry before resolution, same as `resolveToolAllowlist` relies on.
  // Only what the schema cannot see is re-checked below — a token resolving to
  // empty, which it never gets to observe.
  const commandPath = `${serverPath}.command`;
  const command = read(entry.command, commandPath, false);

  if (command.length === 0) {
    throw new InstanceConfigError(`${commandPath}: must be a non-empty string`);
  }

  const args = entry.args?.map((argument, index) =>
    read(argument, `${serverPath}.args[${index}]`, false),
  );

  let childEnv: Record<string, string> | undefined;

  if (entry.env !== undefined) {
    // Null-prototype, as the header path is: the schema accepts any non-empty
    // variable name, and assigning `__proto__` into a normal object hits
    // `Object.prototype`'s setter instead of creating an own property, so the
    // variable would be dropped silently on its way to the child.
    // Mutating a typed empty object's prototype in place, rather than
    // `Object.create(null)`, keeps the value typed without a cast — TS types
    // `Object.create`'s single-argument overload as `any`.
    childEnv = {};
    Object.setPrototypeOf(childEnv, null);

    for (const [name, raw] of Object.entries(entry.env)) {
      childEnv[name] = read(raw, `${serverPath}.env.${name}`, true);
    }
  }

  const config: McpStdioServerConfig = { type: 'stdio', command };

  if (args !== undefined) config.args = Object.freeze(args);

  if (childEnv !== undefined) config.env = Object.freeze(childEnv);

  if (entry.cwd !== undefined) config.cwd = entry.cwd;

  if (protectedValues.length > 0) {
    config.protectedValues = Object.freeze([...new Set(protectedValues)]);
  }

  return config;
}

function assertMcpHeaderNames(
  serverPath: string,
  rawHeaders: Record<string, string>,
): void {
  const namesByFold = new Map<string, string>();

  for (const name of Object.keys(rawHeaders)) {
    const headerPath = `${serverPath}.headers.${name}`;
    const folded = asciiCaseFold(name);
    const prior = namesByFold.get(folded);

    if (prior !== undefined) {
      throw new InstanceConfigError(
        `${serverPath}.headers.${prior} and ${headerPath}: header names collide under ASCII case-folding`,
      );
    }

    if (TRANSPORT_OWNED_MCP_HEADERS.has(folded)) {
      throw new InstanceConfigError(
        `${headerPath}: transport-owned header cannot be configured`,
      );
    }

    namesByFold.set(folded, name);
  }
}

function resolveMcpHeaders(
  serverPath: string,
  rawHeaders: Record<string, string> | undefined,
  protectedValues: Array<string>,
  { env, credentials }: LoaderContext,
): Readonly<Record<string, string>> | undefined {
  if (rawHeaders === undefined) return undefined;
  assertMcpHeaderNames(serverPath, rawHeaders);

  // Same null-prototype construction as `resolveStdioServer`'s `childEnv`.
  const headers: Record<string, string> = {};
  Object.setPrototypeOf(headers, null);

  for (const [name, rawValue] of Object.entries(rawHeaders)) {
    const headerPath = `${serverPath}.headers.${name}`;
    const result = resolvePrivateMcpValue(rawValue, headerPath, env);
    const { value, substituted } = result;
    // Trimmed as the HTTP runtime sends it; the trimmed form is a substring
    // of the untrimmed one, so redacting it covers both spellings.
    protectedValues.push(...substituted.map((secret) => secret.value.trim()));
    credentials.addSubstitutions(result);

    if (value.trim() === '') {
      throw new InstanceConfigError(
        `${headerPath}: must resolve to a non-empty string`,
      );
    }

    headers[name] = value;
  }

  return headers;
}
