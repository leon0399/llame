import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  getNodeValue,
  parseTree as parseJsoncTree,
  printParseErrorCode,
  type ParseError,
  visit,
} from 'jsonc-parser';
import { parse as parseYaml } from 'yaml';
import { parse as parseToml } from 'smol-toml';
import { type RawInstanceConfig } from '../stead-config';
import { InstanceConfigError } from '@workspace/config-interpolation';
import { getConfigValidator } from '../schema';
import {
  isNumber,
  isRecord,
  type UnknownRecord,
} from '@workspace/runtime-safety';
import { describeInstancePath } from './primitives';

// ---- File read + parse -----------------------------------------------

/** Config file formats the loader can parse. The format is picked by the
 *  config file's extension: `.jsonc`/`.json` are JSONC, `.yaml`/`.yml` is
 *  YAML (anchors and merge keys resolved), and `.toml` is TOML. */
type ConfigFormat = 'jsonc' | 'yaml' | 'toml';

function detectConfigFormat(configPath: string): ConfigFormat {
  switch (path.extname(configPath).toLowerCase()) {
    case '.jsonc':
    case '.json':
      return 'jsonc';
    case '.yaml':
    case '.yml':
      return 'yaml';
    case '.toml':
      return 'toml';
    default:
      throw new InstanceConfigError(
        `Unsupported config format "${path.extname(configPath)}" in ${configPath}: expected .jsonc, .json, .yaml/.yml, or .toml`,
      );
  }
}

export function readRawConfig(configPath: string): UnknownRecord | undefined {
  let text: string;

  try {
    text = readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }

    throw new InstanceConfigError(
      `Failed to read ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const result: unknown = parseConfigText(text, configPath);

  if (!isRecord(result)) {
    throw new InstanceConfigError(
      `Invalid ${configPath}: top-level value must be a mapping`,
    );
  }

  return result;
}

/** Parse the config file body according to its extension, returning the
 *  top-level mapping or throwing an `InstanceConfigError` naming the path on
 *  any syntax failure. YAML parses through `yaml.parse`, which resolves
 *  anchors and merge keys by default. The caller only ever sees a record
 *  (or an `undefined` for an empty file), so its return type is the shared
 *  `UnknownRecord` domain boundary rather than `unknown`. */
export function parseConfigText(
  text: string,
  configPath: string,
): UnknownRecord | undefined {
  const format = detectConfigFormat(configPath);

  if (format === 'jsonc') {
    assertNoDuplicateProperties(text, configPath);

    const errors: Array<ParseError> = [];

    const tree = parseJsoncTree(text, errors, {
      allowTrailingComma: true,
      disallowComments: false,
    });

    const result: unknown = tree === undefined ? undefined : getNodeValue(tree);

    if (errors.length > 0) {
      const first = errors[0];
      const { line, column } = offsetToLineColumn(text, first.offset);
      throw new InstanceConfigError(
        `Malformed JSONC in ${configPath} at line ${line}, column ${column}: ${printParseErrorCode(first.error)}`,
      );
    }

    return isRecord(result) ? result : undefined;
  }

  let result: unknown;

  try {
    result =
      format === 'yaml'
        ? // merge:true resolves `<<: *anchor` merge keys in addition to the
          // always-on `*alias` reference expansion.
          // Parser warnings can quote credentials; error-only logging still
          // throws syntax failures, unlike the parser's silent mode.
          parseYaml(text, {
            merge: true,
            logLevel: 'error',
            prettyErrors: false,
          })
        : parseToml(text);
  } catch (error) {
    throw new InstanceConfigError(
      `Malformed ${format === 'yaml' ? 'YAML' : 'TOML'} in ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return isRecord(result) ? result : undefined;
}

function assertNoDuplicateProperties(text: string, configPath: string): void {
  const propertiesByObject = new Map<string, Set<string>>();
  let duplicatePath: ReadonlyArray<string | number> | undefined;

  visit(
    text,
    {
      onObjectProperty(property, _offset, _length, _line, _character, getPath) {
        if (duplicatePath !== undefined) return;
        const objectPath = getPath();
        const objectKey = JSON.stringify(objectPath);
        let properties = propertiesByObject.get(objectKey);

        if (properties === undefined) {
          properties = new Set<string>();
          propertiesByObject.set(objectKey, properties);
        }

        if (properties.has(property)) {
          duplicatePath = [...objectPath, property];

          return;
        }

        properties.add(property);
      },
    },
    { allowTrailingComma: true, disallowComments: false },
  );

  if (duplicatePath !== undefined) {
    throw new InstanceConfigError(
      `Invalid ${configPath}: duplicate property at ${formatConfigPath(duplicatePath)}`,
    );
  }
}

function formatConfigPath(
  pathSegments: ReadonlyArray<string | number>,
): string {
  return pathSegments
    .map((segment, index) =>
      isNumber(segment)
        ? `[${segment}]`
        : index === 0
          ? segment
          : `.${segment}`,
    )
    .join('');
}

function offsetToLineColumn(text: string, offset: number) {
  const upToOffset = text.slice(0, offset);

  // `lastIndexOf` returns -1 when the offset is on the first line, so
  // `length - -1` is the 1-based column with no separate case. Measured
  // against the CLAMPED prefix, since an offset past the end slices short.
  return {
    line: upToOffset.split('\n').length,
    column: upToOffset.length - upToOffset.lastIndexOf('\n'),
  };
}

// ---- Schema validation --------------------------------------------------

export function assertValidRaw(
  raw: UnknownRecord,
  configPath: string,
): asserts raw is RawInstanceConfig {
  const validate = getConfigValidator();

  if (validate(raw)) {
    return;
  }

  const messages = (validate.errors ?? []).map((e) => {
    const instancePath = describeInstancePath(e.instancePath, raw);

    if (e.keyword === 'additionalProperties') {
      // SAFETY: ajv's ErrorObject['params'] isn't discriminated by
      // e.keyword — its type stays a generic union regardless of the
      // runtime check above — but ajv's own docs guarantee the
      // additionalProperties keyword's params always carries this shape.
      const extra = (e.params as { additionalProperty?: string })
        .additionalProperty;

      return `${instancePath}/${extra ?? '?'}: unrecognized key`;
    }

    const providerTypeMatch = /^\/providers\/(\d+)\/type$/.exec(e.instancePath);

    if (e.keyword === 'enum' && providerTypeMatch) {
      // AJV's enum error omits the rejected literal and the entry identity.
      // ajv's enum keyword always carries `allowedValues` on `params`;
      // reading it into `unknown` keeps the fallback truthful if that ever
      // changes.
      const allowed: unknown = e.params.allowedValues;
      const providers: unknown = raw.providers;

      const entry: unknown = Array.isArray(providers)
        ? providers[Number(providerTypeMatch[1])]
        : undefined;

      const value = isRecord(entry) ? entry.type : undefined;

      return `${instancePath}: ${JSON.stringify(value)} is not one of ${JSON.stringify(allowed)}`;
    }

    if (e.keyword === 'not' && instancePath.startsWith('/providers[')) {
      return `${instancePath}.key and ${instancePath}.credential: cannot both be set`;
    }

    return `${instancePath || '/'}: ${e.message ?? 'is invalid'}`;
  });

  throw new InstanceConfigError(
    `Invalid ${configPath}:\n${messages.map((m) => `  - ${m}`).join('\n')}`,
  );
}
