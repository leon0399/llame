/**
 * Published-schema tests (openspec/changes/instance-config, task 4.1 —
 * "Published schema is the validator" and "Raw file with a token on a
 * numeric setting is editor-valid" scenarios from spec.md).
 */
import * as fs from 'node:fs';

import { WHOLE_VALUE_TOKEN_PATTERN } from '@workspace/config-interpolation';
import { InstanceConfigError } from '@workspace/config-interpolation';
import {
  getConfigValidator,
  loadSchemaDocument,
  SCHEMA_PATH,
  type SchemaFileAccess,
} from './schema';
import { isRecord } from '@workspace/runtime-safety';
import { z } from 'zod';
import { webAdapterDefinitions } from '../../web/web-adapter-settings';

function assertIsString(
  value: unknown,
  message: string,
): asserts value is string {
  if (typeof value !== 'string') {
    throw new Error(message);
  }
}

function throwingAccess(): SchemaFileAccess {
  return {
    readFile: () => {
      throw Object.assign(new Error('ENOENT: no such file or directory'), {
        code: 'ENOENT',
      });
    },
  };
}

describe('published schema — single artifact', () => {
  it('loadSchemaDocument returns exactly what is on disk at the published path', () => {
    // SAFETY: JSON.parse returns any; asserting unknown forces toEqual's
    // comparison to type-check without silently inheriting any.
    const onDisk = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8')) as unknown;
    expect(loadSchemaDocument()).toEqual(onDisk);
  });

  it('wraps a missing/unreadable schema artifact as InstanceConfigError, never a raw fs error — a packaging problem must not read like the operator broke their own stead.config.jsonc', () => {
    // .toThrow(InstanceConfigError) already proves it's this module's typed
    // error, not the raw fs ENOENT — the message assertion additionally
    // proves it names the artifact, not just the error type.
    expect(() => loadSchemaDocument(throwingAccess())).toThrow(
      InstanceConfigError,
    );
    expect(() => loadSchemaDocument(throwingAccess())).toThrow(
      /published JSON Schema artifact/,
    );
  });

  it('is a strict-closed schema with the $schema exemption declared', () => {
    const schema = loadSchemaDocument();
    expect(schema.additionalProperties).toBe(false);
    const { properties } = schema;

    if (!isRecord(properties)) {
      throw new Error('expected schema.properties to be a record');
    }

    expect(properties.$schema).toBeDefined();
  });

  it('interpolation.ts WHOLE_VALUE_TOKEN_PATTERN never silently drifts from the published $defs.interpolationToken.pattern', () => {
    const schema = loadSchemaDocument();
    const { $defs } = schema;

    if (!isRecord($defs) || !isRecord($defs.interpolationToken)) {
      throw new Error(
        'expected schema.$defs.interpolationToken to be a record',
      );
    }

    const { pattern } = $defs.interpolationToken;
    assertIsString(
      pattern,
      'expected schema.$defs.interpolationToken.pattern to be a string',
    );
    // WHOLE_VALUE_TOKEN_PATTERN is anchored with ^...$; the JSON Schema
    // "pattern" keyword is implicitly unanchored-but-substring-matched by
    // some engines, so the schema copy is written the same anchored way —
    // compare the literal regex sources, not just observed behavior, so a
    // hand-edit to either side that changes the grammar is caught here
    // rather than discovered as silent runtime divergence.
    expect(WHOLE_VALUE_TOKEN_PATTERN.source).toBe(pattern);
  });
});

describe('published schema — raw (pre-interpolation) file validity, as an editor sees it', () => {
  it('a whole-value token on a numeric setting validates via the token branch', () => {
    const validate = getConfigValidator();
    expect(
      validate({ runs: { timeoutSeconds: '{env:RUN_TIMEOUT_SECONDS:-300}' } }),
    ).toBe(true);
    expect(
      validate({ runs: { maxOutputTokens: '{path:/run/secrets/x}' } }),
    ).toBe(true);
  });

  it('a real number still validates directly', () => {
    const validate = getConfigValidator();
    expect(validate({ runs: { timeoutSeconds: 300 } })).toBe(true);
  });

  it('accepts null on the opt-in Run limits', () => {
    const validate = getConfigValidator();
    expect(validate({ runs: { timeoutSeconds: null } })).toBe(true);
    expect(validate({ tools: { maxStepsPerRun: null } })).toBe(true);
  });

  it('still rejects zero on the opt-in Run limits', () => {
    const validate = getConfigValidator();
    expect(validate({ runs: { timeoutSeconds: 0 } })).toBe(false);
    expect(validate({ tools: { maxStepsPerRun: 0 } })).toBe(false);
  });

  it('accepts and bounds tools.grep through nullable numbers or tokens', () => {
    const validate = getConfigValidator();
    expect(validate({ tools: { grep: null } })).toBe(true);
    expect(validate({ tools: { grep: { maxBytesRead: 33_554_432 } } })).toBe(
      true,
    );
    expect(
      validate({ tools: { grep: { maxFilesExamined: '{env:X:-5000}' } } }),
    ).toBe(true);
    expect(validate({ tools: { grep: { maxFilesExamined: null } } })).toBe(
      true,
    );
    expect(validate({ tools: { grep: { maxFilesExamined: 0 } } })).toBe(false);
    expect(validate({ tools: { grep: { maxFilesExamined: 1.5 } } })).toBe(
      false,
    );
    expect(validate({ tools: { grep: { deadlineSeconds: 5 } } })).toBe(false);
  });

  it('a non-token string on a numeric setting fails validation', () => {
    const validate = getConfigValidator();
    expect(validate({ runs: { timeoutSeconds: 'abc' } })).toBe(false);
  });

  it('a string that merely looks bracey but is not a recognized token fails validation', () => {
    const validate = getConfigValidator();
    expect(validate({ runs: { timeoutSeconds: '{foo}' } })).toBe(false);
  });
});

describe('published schema — built-in web adapters', () => {
  const adapterProperties = z.record(
    z.string(),
    z.object({ properties: z.record(z.string(), z.unknown()).optional() }),
  );

  const publishedSchema = z.object({
    properties: z.object({
      tools: z.object({
        properties: z.object({
          webAdapters: z.object({
            oneOf: z.array(
              z.object({
                type: z.string().optional(),
                properties: adapterProperties.optional(),
              }),
            ),
          }),
        }),
      }),
    }),
  });

  /** What the published schema allows under `tools.webAdapters`, by name. */
  function publishedAdapters() {
    const variants =
      publishedSchema.parse(loadSchemaDocument()).properties.tools.properties
        .webAdapters.oneOf;

    return variants.find((variant) => variant.type === 'object')?.properties;
  }

  it('names exactly the adapters in the definition table', () => {
    expect(Object.keys(publishedAdapters() ?? {}).sort()).toEqual(
      webAdapterDefinitions()
        .map((definition) => definition.name)
        .sort(),
    );
  });

  it('names exactly the settings each definition declares', () => {
    const adapters = publishedAdapters() ?? {};

    const published = webAdapterDefinitions().map((definition) =>
      Object.keys(adapters[definition.name]?.properties ?? {}).sort(),
    );

    const declared = webAdapterDefinitions().map((definition) =>
      Object.keys(definition.settings).sort(),
    );

    expect(published).toEqual(declared);
  });
});
