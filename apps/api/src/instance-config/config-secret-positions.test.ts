/**
 * Keeps every secret position of the instance configuration redacted.
 *
 * A field that holds a secret reaches logs, errors, and model context unless
 * the loader registers it in `ConfiguredCredentialCollector`. Nothing forces
 * the author of a new field to do that, so three tests tie the published
 * schema, the web adapter definitions, and the collector together:
 *
 * - A: every secret-looking string position of the schema is declared in
 *   `SECRET_POSITIONS`, or reviewed as a non-secret below.
 * - B: every web adapter setting declared `'secret'` reaches the collector.
 * - C: a fixture that fills each declared position with its own marker yields
 *   a protected set of exactly those markers. The oracle is the fixture, not
 *   the collector's output.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { isRecord } from '@workspace/runtime-safety';
import { z } from 'zod';
import { loadInstanceConfig } from './config-loader';
import { configuredCredentials } from './configured-credentials';
import { SCHEMA_PATH } from './loader/schema';
import { webAdapterDefinitions } from '../web/web-adapter-settings';

/**
 * `whole`: the resolved value is the secret. `substitutions`: only the
 * `{env:}`/`{path:}` substitutions inside the value are, never the text
 * around them. Pointers are schema positions: `*` is any map key or array
 * item. The collector call that serves each is named beside it.
 */
type SecretPosition = {
  readonly pointer: string;
  readonly semantics: 'whole' | 'substitutions';
};

const SECRET_POSITIONS: ReadonlyArray<SecretPosition> = [
  // loader/providers.ts: onSecret, one site per provider type family
  { pointer: '/providers/*/key', semantics: 'whole' },
  // loader/provider-headers.ts: addSubstitutions
  { pointer: '/providers/*/headers/*', semantics: 'substitutions' },
  // loader/web-search.ts: onSecret
  { pointer: '/webSearch/engines/*/key', semantics: 'whole' },
  // loader/web-adapters.ts: addSecret
  { pointer: '/tools/webAdapters/github/token', semantics: 'whole' },
  // loader/runtime.ts: onSecret
  { pointer: '/credentialStore/keys/*', semantics: 'whole' },
  // loader/mcp-servers.ts: addSubstitutions
  { pointer: '/mcpServers/*/headers/*', semantics: 'substitutions' },
  { pointer: '/mcpServers/*/env/*', semantics: 'substitutions' },
];

/** Secret-named string positions reviewed as not holding a secret. */
const REVIEWED_NON_SECRETS: ReadonlyArray<{
  readonly pointer: string;
  readonly reason: string;
}> = [
  {
    pointer: '/providers/*/credential',
    reason:
      'the name of a stored Credential, never its value; the schema forbids interpolation in it',
  },
];

/**
 * A position is secret-looking when the nearest named segment of its pointer
 * has one of these words. Words are whole: `key` matches `key` and `apiKey`,
 * not `keyboard`; `token` matches `firstTokenTimeoutSeconds` but the numeric
 * settings that carry an interpolation token are not string positions here
 * (see `collectStringPositions`), and `maxOutputTokens` is a plural.
 */
const SECRET_WORDS: ReadonlySet<string> = new Set([
  'key',
  'keys',
  'token',
  'secret',
  'password',
  'passphrase',
  'credential',
  'auth',
  'authorization',
  'bearer',
  'cookie',
  'headers',
  'env',
]);

function wordsOf(name: string): ReadonlyArray<string> {
  return name
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
}

function looksSecret(pointer: string): boolean {
  const name = pointer
    .split('/')
    .filter((segment) => segment !== '' && segment !== '*')
    .at(-1);

  return name !== undefined && wordsOf(name).some((w) => SECRET_WORDS.has(w));
}

/** The subset of JSON Schema this test reads. */
type SchemaNode = {
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, SchemaNode>>;
  readonly type?: string | ReadonlyArray<string>;
  readonly const?: string;
  readonly enum?: ReadonlyArray<string>;
  readonly allOf?: ReadonlyArray<SchemaNode>;
  readonly anyOf?: ReadonlyArray<SchemaNode>;
  readonly oneOf?: ReadonlyArray<SchemaNode>;
  readonly if?: SchemaNode;
  readonly then?: SchemaNode;
  readonly else?: SchemaNode;
  readonly properties?: Readonly<Record<string, SchemaNode | boolean>>;
  readonly additionalProperties?: SchemaNode | boolean;
  readonly patternProperties?: Readonly<Record<string, SchemaNode>>;
  readonly items?: SchemaNode;
};

function readSchema(): SchemaNode {
  const parsed: unknown = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));

  return z.custom<SchemaNode>(isRecord).parse(parsed);
}

function resolveReference(root: SchemaNode, reference: string): SchemaNode {
  const [group, name] = reference.slice('#/'.length).split('/');
  const resolved = group === '$defs' ? root.$defs?.[name ?? ''] : undefined;

  if (resolved === undefined) throw new Error(`unresolved ${reference}`);

  return resolved;
}

function isStringTyped(node: SchemaNode): boolean {
  return [node.type].flat().includes('string');
}

/**
 * Every config position the schema types as a string, as a pointer with `*`
 * for map keys and array items. `$ref`s, `allOf`/`anyOf`/`oneOf`, and the
 * `then` of an `if` are followed. The `interpolationToken` definition is not
 * a string position: the schema allows it only as the whole value of a
 * numeric setting, so `numberOrToken` fields are not string-typed.
 */
function collectStringPositions(root: SchemaNode): ReadonlySet<string> {
  const positions = new Set<string>();

  const visit = (
    node: SchemaNode | boolean | undefined,
    pointer: string,
    references: ReadonlyArray<string>,
  ): void => {
    if (node === undefined || node === true || node === false) return;

    if (node.$ref !== undefined) {
      const key = `${node.$ref}@${pointer}`;

      if (node.$ref.endsWith('/interpolationToken')) return;

      if (references.includes(key)) return;
      visit(resolveReference(root, node.$ref), pointer, [...references, key]);

      return;
    }

    if (isStringTyped(node)) positions.add(pointer);

    const branches = [
      ...(node.allOf ?? []),
      ...(node.anyOf ?? []),
      ...(node.oneOf ?? []),
      ...[node.then, node.else].flatMap((branch) => branch ?? []),
    ];

    for (const branch of branches) visit(branch, pointer, references);

    for (const [name, child] of Object.entries(node.properties ?? {})) {
      visit(child, `${pointer}/${name}`, references);
    }

    visit(node.additionalProperties, `${pointer}/*`, references);

    for (const child of Object.values(node.patternProperties ?? {})) {
      visit(child, `${pointer}/*`, references);
    }

    visit(node.items, `${pointer}/*`, references);
  };

  visit(root, '', []);

  return positions;
}

/** The secret-looking string positions of `root` that are neither declared nor reviewed. */
function unaccountedSecretPositions(root: SchemaNode): Array<string> {
  const accounted = new Set([
    ...SECRET_POSITIONS.map(({ pointer }) => pointer),
    ...REVIEWED_NON_SECRETS.map(({ pointer }) => pointer),
  ]);

  return [...collectStringPositions(root)]
    .filter((pointer) => looksSecret(pointer) && !accounted.has(pointer))
    .sort();
}

describe('instance configuration secret positions', () => {
  describe('A: the schema', () => {
    it('declares or reviews every secret-looking string position', () => {
      expect(unaccountedSecretPositions(readSchema())).toEqual([]);
    });

    it('detects an undeclared secret-named string property', () => {
      const root = readSchema();
      const entry = root.$defs?.providerEntry;

      if (entry?.properties === undefined) throw new Error('no providerEntry');
      Object.assign(entry.properties, { apiToken: { type: 'string' } });

      expect(unaccountedSecretPositions(root)).toEqual([
        '/providers/*/apiToken',
      ]);
    });

    it('does not report numeric token limits or the credentialStore container', () => {
      const positions = collectStringPositions(readSchema());

      expect(positions).not.toContain('/models/*/firstTokenTimeoutSeconds');
      expect(positions).not.toContain('/credentialStore');
    });

    it('keeps every declared and reviewed pointer on a real string position', () => {
      const positions = collectStringPositions(readSchema());

      const stale = [
        ...SECRET_POSITIONS.map(({ pointer }) => pointer),
        ...REVIEWED_NON_SECRETS.map(({ pointer }) => pointer),
      ].filter((pointer) => !positions.has(pointer));

      expect(stale).toEqual([]);
    });
  });

  describe('B: web adapter settings', () => {
    it('protects every setting an adapter declares secret', () => {
      const secretSettings = webAdapterDefinitions().flatMap((definition) =>
        Object.entries(definition.settings)
          .filter(([, kind]) => kind === 'secret')
          .map(([setting]) => ({ adapter: definition.name, setting })),
      );

      expect(secretSettings.length).toBeGreaterThan(0);

      const declared = new Set(SECRET_POSITIONS.map(({ pointer }) => pointer));
      const unprotected: Array<string> = [];

      for (const { adapter, setting } of secretSettings) {
        const pointer = `/tools/webAdapters/${adapter}/${setting}`;
        const marker = markerFor(pointer);

        const config = loadFixture(
          JSON.stringify({
            tools: {
              webAdapters: {
                [adapter]: { [setting]: '{env:ADAPTER_SECRET}' },
              },
            },
          }),
          { ADAPTER_SECRET: marker },
        );

        if (
          !declared.has(pointer) ||
          !configuredCredentials(config).includes(marker)
        ) {
          unprotected.push(pointer);
        }
      }

      expect(unprotected).toEqual([]);
    });
  });

  describe('C: the redaction set', () => {
    it('holds exactly the marker of every declared position', () => {
      const markers: Array<string> = [];
      const reached = new Set<string>();
      const env: Record<string, string> = {};

      /**
       * The config value for one fixture position, with its marker recorded.
       * A `substitutions` position carries long literal text around the
       * substitution; that text must stay out of the set.
       */
      const place = (
        pointer: string,
        concrete: string,
        form: 'literal' | 'token' = 'literal',
      ): string => {
        const position = SECRET_POSITIONS.find((p) => p.pointer === pointer);

        if (position === undefined) throw new Error(`undeclared ${pointer}`);
        const marker = markerFor(concrete);
        markers.push(marker);
        reached.add(pointer);

        if (position.semantics === 'whole' && form === 'literal') return marker;
        const name = `FIXTURE_SECRET_${markers.length}`;
        env[name] = marker;

        return position.semantics === 'whole'
          ? `{env:${name}}`
          : `literal text around the substitution {env:${name}} stays visible`;
      };

      const schema = readSchema();

      // One entry per schema type that can hold a key, so a new provider or
      // engine type fails here until the fixture covers it.
      const providers = keyBearingProviderTypes(schema).map((type, i) => {
        const entry = {
          id: `provider${i}`,
          type,
          key: place('/providers/*/key', `/providers/${i}/key`),
          headers: {
            'X-Fixture': place(
              '/providers/*/headers/*',
              `/providers/${i}/headers/X-Fixture`,
            ),
          },
        };

        // The schema requires an endpoint for these and forbids it for opencode-go.
        if (type === 'openai-completions' || type === 'system-one') {
          Object.assign(entry, { baseUrl: 'https://llm.example.test/v1' });
        }

        return entry;
      });

      const engines = keyBearingEngineTypes(schema).map((type, i) => {
        const entry = {
          id: `engine${i}`,
          type,
          key: place('/webSearch/engines/*/key', `/webSearch/engines/${i}/key`),
        };

        if (type === 'yandex') Object.assign(entry, { searchType: 'com' });

        return entry;
      });

      const config = {
        providers,
        webSearch: { engines, chain: engines.map(({ id }) => id) },
        credentialStore: {
          keys: [0, 1].map((i) =>
            place('/credentialStore/keys/*', `/credentialStore/keys/${i}`),
          ),
        },
        tools: {
          webAdapters: {
            github: {
              token: place(
                '/tools/webAdapters/github/token',
                '/tools/webAdapters/github/token',
                'token',
              ),
            },
          },
        },
        mcpServers: {
          remote: {
            type: 'http',
            url: 'https://mcp.example.test/mcp',
            headers: {
              Authorization: place(
                '/mcpServers/*/headers/*',
                '/mcpServers/remote/headers/Authorization',
              ),
            },
          },
          local: {
            type: 'stdio',
            command: 'mcp-server',
            env: {
              API_TOKEN: place(
                '/mcpServers/*/env/*',
                '/mcpServers/local/env/API_TOKEN',
              ),
            },
          },
        },
      };

      const unreached = SECRET_POSITIONS.flatMap(({ pointer }) =>
        reached.has(pointer) ? [] : [pointer],
      );

      expect(unreached).toEqual([]);

      const loaded = loadFixture(JSON.stringify(config), env);

      expect([...configuredCredentials(loaded)].sort()).toEqual(
        markers.toSorted(),
      );
    });
  });
});

/** A distinct base64 value of 32 bytes, so it is a valid `credentialStore` key too. */
function markerFor(concrete: string): string {
  return createHash('sha256').update(concrete).digest('base64');
}

/** The `const` of a property schema, or none when it has no such constant. */
function constantOf(
  property: SchemaNode | boolean | undefined,
): string | undefined {
  return property === undefined || property === true || property === false
    ? undefined
    : property.const;
}

/** The provider types the schema lets carry a `key`. */
function keyBearingProviderTypes(schema: SchemaNode): Array<string> {
  const forbidden = new Set(
    (schema.$defs?.providerEntry?.allOf ?? [])
      .filter((rule) => rule.then?.properties?.key === false)
      .map((rule) => constantOf(rule.if?.properties?.type)),
  );

  return (schema.$defs?.providerType?.enum ?? []).filter(
    (type) => !forbidden.has(type),
  );
}

/** The web search engine types the schema lets carry a `key`. */
function keyBearingEngineTypes(schema: SchemaNode): Array<string> {
  return (schema.$defs?.webSearchEngine?.oneOf ?? []).flatMap((branch) => {
    const { key, type } = branch.properties ?? {};

    if (key === undefined || type === undefined || type === true) return [];

    if (type === false) return [];

    return [type.const ?? type.enum ?? []].flat();
  });
}

function loadFixture(document: string, env: Record<string, string>) {
  const directory = mkdtempSync(path.join(tmpdir(), 'stead-secret-positions-'));
  const file = path.join(directory, 'stead.config.json');
  writeFileSync(file, document);

  return loadInstanceConfig({ ...env, STEAD_CONFIG_PATH: file });
}
