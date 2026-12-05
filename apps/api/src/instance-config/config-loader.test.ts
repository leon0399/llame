/**
 * Config loader unit tests (openspec/changes/instance-config, task 4.1),
 * plus the numeric-coercion / precedence behavior that lives in
 * config-loader.ts's per-leaf resolvers. Precedence is file > built-in
 * default — the environment reaches config only via {env:...} interpolation
 * tokens inside the file (no bare env-var fallback).
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { InstanceConfigError } from '@workspace/config-interpolation';
import { renderRequestHeaders } from '../models/request-headers';
import { toPublicModel } from '../models/model-catalog';
import { resolveEmbeddingBackendConfig } from '../search/embedding/search-embed.worker';
import {
  renderSystemPromptTemplate,
  type TemporalAnchor,
} from './prompt-loader';
import {
  configuredCredentials,
  protectStoredValue,
} from './configured-credentials';

const TEST_ANCHOR: TemporalAnchor = {
  systemTime: '2000-01-01 00:00+00:00',
  systemTimezone: 'UTC',
};

import {
  loadInstanceConfig as loadInstanceConfigFromPath,
  resolveConfigPath,
  resolvePermissionModes,
} from './config-loader';
import { DEFAULT_EMBEDDING_BATCH_SIZE } from './stead-config';
import {
  BUILT_IN_DEFAULTS,
  DEFAULT_DISCOURSE_HOSTS,
  builtInWebAdapterNames,
  resolveBuiltInWebAdapters,
} from './stead-config-defaults';
import { RUN_EXECUTION_CEILING_SECONDS } from '../runs/run-queues';
import { matchesAllowedToolId } from '../tools/tool-id';

/** Narrows a `catch`-clause `unknown` to its message without a cast; fails the test loudly if the caught value is not an `Error`. */
function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) {
    throw new Error(`expected an Error instance, got ${String(err)}`);
  }

  return err.message;
}

// Every variable a `{env:...}` token in this file resolves against `process.env`
// (i.e. a test that calls `loadInstanceConfig()` with no explicit env). Each is
// cleared before and restored after every test, so an ambient value on the host
// or in CI cannot decide the outcome.
const ENV_KEYS = [
  'STEAD_CONFIG_PATH',
  'DEFAULT_MODEL_ID',
  'TITLE_GENERATION_MODEL_ID',
  'RUN_MAX_OUTPUT_TOKENS',
  'RUN_HEARTBEAT_SECONDS',
  'RUN_TIMEOUT_SECONDS',
  'QUOTA_WAIT_MAX_SECONDS_TEST',
  'QUOTA_WAIT_MAX_SECONDS_SECRET',
  'TRUST_PROXY',
  'EMPTY_TIMEOUT',
  'EMPTY_TOKEN',
  'IC_LOADER_REQUIRED_VAR',
  'IC_GREP_ENTRIES',
  'IC_GREP_FILE_BYTES',
  'IC_GREP_FILES',
  'IC_GREP_UNSET',
  'MISSING_STDIO_SECRET',
  'PM_BASE_URL',
  'PM_KEY',
  'PM_KEY_UNSET',
  'RUN_MAX_OUTPUT_TOKENS_SRC',
  'RUN_TIMEOUT_SECONDS_SRC',
  'TRUST_PROXY_SRC',
  'IC_MODEL_MAX_OUTPUT_TOKENS',
  'PROVIDER_OPTIONS_SECRET',
  'IC_MODEL_FIRST_TOKEN_TIMEOUT',
  'GITHUB_READ_TOKEN',
  'ROLE_MODEL',
  'ROLE_EFFORT',
  'ROLE_UNKNOWN_MODEL',
  'K',
] as const;

let originalEnv: Record<string, string | undefined>;
let tmpDir: string;

function loadInstanceConfig(env: NodeJS.ProcessEnv = process.env) {
  return loadInstanceConfigFromPath({
    ...env,
    STEAD_CONFIG_PATH:
      env.STEAD_CONFIG_PATH ?? path.join(tmpDir, 'stead.config.json'),
  });
}

beforeEach(() => {
  originalEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

  for (const k of ENV_KEYS) delete process.env[k];

  tmpDir = mkdtempSync(path.join(tmpdir(), 'stead-instance-config-'));
  process.env.STEAD_CONFIG_PATH = path.join(tmpDir, 'stead.config.json');
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k];
    else process.env[k] = originalEnv[k];
  }
});

function writeConfig(content: string, filename = 'stead.config.json'): string {
  const file = path.join(tmpDir, filename);
  writeFileSync(file, content);

  return file;
}

function writePrompt(content: string, filename: string): string {
  const file = path.join(tmpDir, filename);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);

  return file;
}

/** A single minimal `providers[]` entry, reused across fixtures that just need a provider id `models[].provider` can reference. */
const SINGLE_PROVIDER_JSON =
  '"providers": [{ "id": "p", "type": "openai-responses" }]';

/**
 * A minimal valid `providers[]`/`models[]` pair naming a single model with
 * the given id — spliced into fixtures that set `defaults.selector` (or
 * `titleGenerationSelector`) to a value they expect to resolve successfully.
 * Boot now validates that pointer against `models[]` (providers-and-models-
 * as-code, #167), so a fixture asserting a specific resolved modelId must
 * also configure a model with that id, or it fails the boot validation this
 * spec block isn't testing.
 */
function modelFixtureJson(modelId: string): string {
  return `${SINGLE_PROVIDER_JSON}, "models": [{ "id": ${JSON.stringify(modelId)}, "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000 }]`;
}

function renderFirstModel(): string {
  const model = loadInstanceConfig().models[0];

  return renderSystemPromptTemplate({
    template: model.systemPromptTemplate,
    model,
    anchor: TEST_ANCHOR,
  }).text;
}

describe('resolveConfigPath', () => {
  it('STEAD_CONFIG_PATH overrides the default location', () => {
    expect(resolveConfigPath({ STEAD_CONFIG_PATH: 'custom.json' })).toBe(
      path.join(process.cwd(), 'custom.json'),
    );
  });

  it('discovers a lone stead.config.json and parses it as JSONC', () => {
    const jsonPath = path.join(tmpDir, 'stead.config.json');
    writeFileSync(
      jsonPath,
      `{
        // comment
        "runs": { "timeoutSeconds": 123, },
      }`,
    );
    expect(resolveConfigPath({}, tmpDir)).toBe(jsonPath);
    expect(loadInstanceConfig().runs.timeoutSeconds).toBe(123);
  });

  it.each(['jsonc', 'json', 'yaml', 'yml', 'toml'])(
    'discovers a lone stead.config.%s (no override)',
    (ext) => {
      const file = path.join(tmpDir, `stead.config.${ext}`);
      writeFileSync(file, '');
      expect(resolveConfigPath({}, tmpDir)).toBe(file);
    },
  );

  it('fails boot when more than one stead.config.* exists (no override)', () => {
    writeFileSync(path.join(tmpDir, 'stead.config.json'), '{}');
    writeFileSync(path.join(tmpDir, 'stead.config.jsonc'), '{}');
    expect(() => resolveConfigPath({}, tmpDir)).toThrow(
      /multiple config files: .*stead\.config\.jsonc, .*stead\.config\.json;/u,
    );
  });

  it('returns the absent .jsonc default when no config exists (no override)', () => {
    expect(resolveConfigPath({}, tmpDir)).toBe(
      path.join(tmpDir, 'stead.config.jsonc'),
    );
  });
});

describe('resolvePermissionModes', () => {
  const configPath = 'tools.permissionModes';

  function expectPermissionModesError(
    raw: string | ReadonlyArray<string>,
    expected: string,
  ): void {
    let thrown: unknown;

    try {
      resolvePermissionModes({ configPath, present: true, raw });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(InstanceConfigError);
    expect(errorMessage(thrown)).toBe(expected);
  }

  it('rejects a non-array with the exact type error', () => {
    expectPermissionModesError(
      'x',
      `${configPath}: must be an array of strings`,
    );
  });

  it('rejects an empty array with the exact empty-value error', () => {
    expectPermissionModesError([], `${configPath}: must not be empty`);
  });

  it('rejects an unknown mode with the exact unknown-mode error', () => {
    expectPermissionModesError(
      ['default', 'write'],
      `${configPath}: unknown permission mode "write"`,
    );
  });

  it('rejects a duplicate mode with the exact duplicate-mode error', () => {
    expectPermissionModesError(
      ['default', 'default'],
      `${configPath}: duplicate permission mode "default"`,
    );
  });

  it('requires the default mode with the exact missing-default error', () => {
    expectPermissionModesError(
      ['bypass'],
      `${configPath}: must include "default"`,
    );
  });

  it('returns explicitly enabled modes in order', () => {
    expect(
      resolvePermissionModes({
        configPath,
        present: true,
        raw: ['default', 'bypass'],
      }),
    ).toEqual(['default', 'bypass']);
  });

  it('returns the built-in default when the setting is absent', () => {
    expect(
      resolvePermissionModes({ configPath, present: false, raw: undefined }),
    ).toEqual(['default']);
  });
});

describe('loadInstanceConfig — file presence', () => {
  it('boots on documented built-in defaults with no error when the file is absent', () => {
    // `tools.allowed` is derived, so the empty fixture default differs: with no
    // webSearch, no machines.default, and no knowledge.root only these tools are offered.
    expect(loadInstanceConfig()).toEqual({
      ...BUILT_IN_DEFAULTS,
      tools: {
        ...BUILT_IN_DEFAULTS.tools,
        allowed: ['wait', 'search_conversations'],
        // The built-in defaults hold no adapters: the loader resolves them
        // from the installed point.
        webAdapters: resolveBuiltInWebAdapters(),
      },
    });
  });

  it('resolves entirely from an explicitly passed env — process.env is never consulted', () => {
    process.env.IC_LOADER_TRUST = 'from-process-env';
    writeConfig(`{
      "defaults": { "selector": "{env:IC_LOADER_MODEL:-}" },
      "http": { "trustProxy": "{env:IC_LOADER_TRUST:-1}" },
      ${modelFixtureJson('from-custom-env')}
    }`);
    const config = loadInstanceConfig({ IC_LOADER_MODEL: 'from-custom-env' });
    // Interpolation reads the passed env only:
    expect(config.defaults.selector).toBe('from-custom-env');
    // IC_LOADER_TRUST is set in process.env but NOT in the passed env — the
    // token's :- default applies, proving process.env is never consulted.
    expect(config.http.trustProxy).toBe('1');
    delete process.env.IC_LOADER_TRUST;
  });

  it('populates settings from a well-formed file', () => {
    writeConfig(`{
      "defaults": { "selector": "system:openai:gpt-5.4-mini" },
      "runs": { "timeoutSeconds": 120 },
      ${modelFixtureJson('system:openai:gpt-5.4-mini')}
    }`);
    const config = loadInstanceConfig();
    expect(config.defaults.selector).toBe('system:openai:gpt-5.4-mini');
    expect(config.runs.timeoutSeconds).toBe(120);
    // Untouched settings still carry their built-in defaults.
    expect(config.runs.heartbeatSeconds).toBe(15);
  });

  it('the committed stead.config.jsonc.example loads clean (cp example = working instance)', () => {
    // The example is the documented quickstart (`cp` it and boot) — pin that
    // it stays loader-valid as it evolves, and that tool calling + search are
    // enabled by default per the operator posture it recommends. The example
    // lives under a `.example` suffix (a `cp` template, not a bootable name),
    // so this loads a `.jsonc` copy exactly as an operator's `cp` would.
    const examplePath = path.resolve(
      __dirname,
      '../../stead.config.jsonc.example',
    );

    const copy = path.join(tmpDir, 'stead.config.jsonc');
    writeFileSync(copy, readFileSync(examplePath, 'utf8'));
    process.env.STEAD_CONFIG_PATH = copy;
    const config = loadInstanceConfig();
    expect(config.defaults.selector).toBe('system:openai:gpt-5.4-mini');
    expect(config.tools.allowed).toContain('search_conversations');
    // Run limits are opt-in: the shipped example configures none, so a fresh
    // `cp`-and-boot instance runs with no budget and no step cap.
    expect(config.runs.timeoutSeconds).toBeNull();
    expect(config.tools.maxStepsPerRun).toBeNull();
  });

  it('accepts comments and trailing commas (JSONC)', () => {
    writeConfig(`{
      // instance defaults
      "defaults": {
        "selector": "system:openai:gpt-5.4-mini", // trailing comma below
      },
      /* runs block */
      "runs": { "timeoutSeconds": 90, },
      ${modelFixtureJson('system:openai:gpt-5.4-mini')},
    }`);
    const config = loadInstanceConfig();
    expect(config.defaults.selector).toBe('system:openai:gpt-5.4-mini');
    expect(config.runs.timeoutSeconds).toBe(90);
  });

  it('fails loudly, naming the file and parse location, on malformed JSONC', () => {
    const file = writeConfig('{ "defaults": { "selector": "x", } ');
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).toContain(file);
      expect(errorMessage(error)).toMatch(/line \d+, column \d+/);
    }
  });

  it('STEAD_CONFIG_PATH loads that file instead of the default location', () => {
    writeConfig(
      `{ "defaults": { "selector": "from-override" }, ${modelFixtureJson('from-override')} }`,
      'somewhere-else.json',
    );
    process.env.STEAD_CONFIG_PATH = path.join(tmpDir, 'somewhere-else.json');
    expect(loadInstanceConfig().defaults.selector).toBe('from-override');
  });

  it('a top-level $schema key is exempt and ignored', () => {
    writeConfig(`{
      "$schema": "./stead.config.schema.json",
      "defaults": { "selector": "system:openai:gpt-5.4-mini" },
      ${modelFixtureJson('system:openai:gpt-5.4-mini')}
    }`);
    expect(loadInstanceConfig().defaults.selector).toBe(
      'system:openai:gpt-5.4-mini',
    );
  });

  it('rejects a top-level JSON array instead of coercing it to a config object', () => {
    writeConfig('[]');

    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(
      /top-level value must be a mapping/,
    );
  });

  it('maps a non-ENOENT config read failure to a path-scoped error', () => {
    process.env.STEAD_CONFIG_PATH = tmpDir;

    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(tmpDir);
  });
});

describe('loadInstanceConfig — YAML (with anchors) and TOML', () => {
  const YAML = `\
defaults:
  selector: system:openai:gpt-5.4-mini
providers:
  - &base_provider
    type: openai-responses
    id: p
  - <<: *base_provider
    id: p2
models:
  - id: system:openai:gpt-5.4-mini
    provider: p
    providerModelId: x
    contextWindowTokens: 1000
runs:
  timeoutSeconds: 120
`;

  const TOML = `\
[defaults]
selector = "system:openai:gpt-5.4-mini"

[[providers]]
id = "p"
type = "openai-responses"

[[models]]
id = "system:openai:gpt-5.4-mini"
provider = "p"
providerModelId = "x"
contextWindowTokens = 1000

[runs]
timeoutSeconds = 120
`;

  it('loads a .yaml config, resolving anchors and merge keys', () => {
    writeConfig(YAML, 'stead.config.yaml');
    process.env.STEAD_CONFIG_PATH = path.join(tmpDir, 'stead.config.yaml');

    const config = loadInstanceConfig();
    expect(config.defaults.selector).toBe('system:openai:gpt-5.4-mini');
    expect(config.runs.timeoutSeconds).toBe(120);
    // The merged-and-overridden second provider proves the *base_provider
    // alias dereferenced; without alias expansion the fixture would fail.
    expect(config.providers.map((p) => p['id'])).toEqual(['p', 'p2']);
  });

  it('loads a .yml config identically to .yaml', () => {
    writeConfig(YAML, 'stead.config.yml');
    process.env.STEAD_CONFIG_PATH = path.join(tmpDir, 'stead.config.yml');

    expect(loadInstanceConfig().defaults.selector).toBe(
      'system:openai:gpt-5.4-mini',
    );
  });

  it('loads a .toml config', () => {
    writeConfig(TOML, 'stead.config.toml');
    process.env.STEAD_CONFIG_PATH = path.join(tmpDir, 'stead.config.toml');

    const config = loadInstanceConfig();
    expect(config.defaults.selector).toBe('system:openai:gpt-5.4-mini');
    expect(config.runs.timeoutSeconds).toBe(120);
  });

  it('does not emit source-bearing YAML warnings for literal credentials', () => {
    const credential = 'SYNTHETIC_EXPORT_SECRET_MARKER';

    const warning = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => {});

    try {
      const file = writeConfig(
        YAML.replace(
          '    id: p\n',
          `    id: p\n    key: !unrecognized ${credential}\n`,
        ),
        'tagged.yaml',
      );

      process.env.STEAD_CONFIG_PATH = file;
      const config = loadInstanceConfig();

      expect(config.providers[0]).toMatchObject({ key: credential });
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  it('fails loudly, naming the file, on malformed YAML', () => {
    const credential = 'SYNTHETIC_EXPORT_SECRET_MARKER';
    const file = writeConfig(`providers: [${credential}`, 'bad.yaml');
    process.env.STEAD_CONFIG_PATH = file;

    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).toContain(file);
      expect(errorMessage(error)).toContain('Malformed YAML');
      expect(errorMessage(error)).not.toContain(credential);
    }
  });

  it('fails loudly, naming the file, on malformed TOML', () => {
    const file = writeConfig('defaults = [unclosed', 'bad.toml');
    process.env.STEAD_CONFIG_PATH = file;

    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).toContain(file);
      expect(errorMessage(error)).toContain('Malformed TOML');
    }
  });

  it('rejects an unsupported config extension', () => {
    const file = writeConfig('{}', 'stead.config.txt');
    process.env.STEAD_CONFIG_PATH = file;

    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/Unsupported config format/);
  });
});

describe('loadInstanceConfig — strict schema', () => {
  it('fails on an unknown key, naming the offending path', () => {
    writeConfig('{ "runs": { "timoutSeconds": 100 } }');
    expect(() => loadInstanceConfig()).toThrow(/timoutSeconds/);
  });

  it('rejects the killed compaction.* instance setting as unknown', () => {
    writeConfig('{ "compaction": { "tokenThreshold": 1000 } }');
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/compaction/);
  });

  it('fails on a value of the wrong type', () => {
    writeConfig('{ "runs": { "timeoutSeconds": "not-a-number-or-token" } }');
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/timeoutSeconds/);
  });
});

describe('loadInstanceConfig — whole-value numeric interpolation (task 2.2)', () => {
  it('coerces a resolved whole-value token to a number', () => {
    process.env.RUN_TIMEOUT_SECONDS_SRC = '450';
    writeConfig(
      '{ "runs": { "timeoutSeconds": "{env:RUN_TIMEOUT_SECONDS_SRC}" } }',
    );
    expect(loadInstanceConfig().runs.timeoutSeconds).toBe(450);
    delete process.env.RUN_TIMEOUT_SECONDS_SRC;
  });

  it('fails startup, naming the path, when the resolved value does not coerce to a number', () => {
    process.env.RUN_TIMEOUT_SECONDS_SRC = 'not-a-number';
    writeConfig(
      '{ "runs": { "timeoutSeconds": "{env:RUN_TIMEOUT_SECONDS_SRC}" } }',
    );
    expect(() => loadInstanceConfig()).toThrow(/runs\.timeoutSeconds/);
    delete process.env.RUN_TIMEOUT_SECONDS_SRC;
  });

  it('fails startup, naming the path, on a literal negative number in the file', () => {
    // Caught by the raw-shape ajv validation stage (integer, minimum: 1),
    // before resolveNumeric's own defense-in-depth check ever runs — so the
    // path is named ajv-style (slash), not the dotted config-path style
    // resolveNumeric uses for values it resolves itself.
    writeConfig('{ "runs": { "timeoutSeconds": -5 } }');
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/runs\/timeoutSeconds/);
  });

  it('fails startup, naming the path, on a literal fractional number in the file', () => {
    writeConfig('{ "runs": { "heartbeatSeconds": 2.5 } }');
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/runs\/heartbeatSeconds/);
  });

  it('fails startup, naming the path, when a token resolves to a non-positive number', () => {
    process.env.RUN_TIMEOUT_SECONDS_SRC = '-5';
    writeConfig(
      '{ "runs": { "timeoutSeconds": "{env:RUN_TIMEOUT_SECONDS_SRC}" } }',
    );
    expect(() => loadInstanceConfig()).toThrow(/runs\.timeoutSeconds/);
    delete process.env.RUN_TIMEOUT_SECONDS_SRC;
  });

  it('fails startup, naming the path, when a token resolves to a fractional number', () => {
    process.env.RUN_TIMEOUT_SECONDS_SRC = '2.5';
    writeConfig(
      '{ "runs": { "timeoutSeconds": "{env:RUN_TIMEOUT_SECONDS_SRC}" } }',
    );
    expect(() => loadInstanceConfig()).toThrow(/runs\.timeoutSeconds/);
    delete process.env.RUN_TIMEOUT_SECONDS_SRC;
  });

  // (The "token resolving to a valid positive integer passes" case is
  // already covered by the first test in this block — not re-asserted here.)

  it("enforces pg-boss's >= 10 heartbeatSeconds floor even for an {env:...}-interpolated value (design D7 / review)", () => {
    // A literal `5` is caught by the schema's minimum:10; an {env:...} token
    // bypasses that (the token only has to be a valid string), so the floor
    // must ALSO be enforced post-interpolation — otherwise boot crashes with a
    // raw pg-boss assertion instead of a clear config error.
    process.env.RUN_HEARTBEAT_SECONDS = '5';
    writeConfig(
      '{ "runs": { "heartbeatSeconds": "{env:RUN_HEARTBEAT_SECONDS}" } }',
    );
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/runs\.heartbeatSeconds/);
    expect(() => loadInstanceConfig()).toThrow(/>= 10/);
  });

  it('empty resolution on a nullable numeric key means unset (null)', () => {
    writeConfig(
      '{ "runs": { "maxOutputTokens": "{env:RUN_MAX_OUTPUT_TOKENS_SRC:-}" } }',
    );
    expect(loadInstanceConfig().runs.maxOutputTokens).toBeNull();
  });

  it('empty resolution on a nullable string key means unset (null) — the spec.md TRUST_PROXY example', () => {
    writeConfig('{ "http": { "trustProxy": "{env:TRUST_PROXY_SRC:-}" } }');
    expect(loadInstanceConfig().http.trustProxy).toBeNull();
  });

  it('fails startup, naming the config path, when a string setting has a required env token and the variable is unset', () => {
    writeConfig('{ "http": { "trustProxy": "{env:IC_LOADER_REQUIRED_VAR}" } }');
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/http\.trustProxy/);
    expect(() => loadInstanceConfig()).toThrow(/IC_LOADER_REQUIRED_VAR/);
  });

  it('rejects an empty token resolution on a required numeric setting', () => {
    // runs.timeoutSeconds is opt-in and resolves empty to null; db.poolSize is
    // required, so the same empty token must still fail loudly.
    writeConfig('{ "db": { "poolSize": "{env:EMPTY_TIMEOUT:-}" } }');

    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/db\.poolSize/);
    expect(() => loadInstanceConfig()).toThrow(/empty value/);
  });

  it('embeds a token within a string-typed setting', () => {
    process.env.RUN_TIMEOUT_SECONDS_SRC = 'gpt-5.4-nano';
    writeConfig(
      `{ "defaults": { "selector": "system:openai:{env:RUN_TIMEOUT_SECONDS_SRC}" }, ${modelFixtureJson('system:openai:gpt-5.4-nano')} }`,
    );
    expect(loadInstanceConfig().defaults.selector).toBe(
      'system:openai:gpt-5.4-nano',
    );
    delete process.env.RUN_TIMEOUT_SECONDS_SRC;
  });

  it('resolves a {path:...} secret to its trimmed file contents', () => {
    const secretFile = path.join(tmpDir, 'model-id.secret');
    writeFileSync(secretFile, '  system:openai:gpt-5.4-mini  \n');
    writeConfig(
      `{ "defaults": { "selector": "{path:${secretFile.replaceAll('\\', String.raw`\\`)}}" }, ${modelFixtureJson('system:openai:gpt-5.4-mini')} }`,
    );
    expect(loadInstanceConfig().defaults.selector).toBe(
      'system:openai:gpt-5.4-mini',
    );
  });

  it('fails startup, naming the location, when the {path:...} file is missing', () => {
    const missing = path.join(tmpDir, 'does-not-exist.secret');
    writeConfig(`{ "defaults": { "selector": "{path:${missing}}" } }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).toContain(missing);
    }
  });

  it('{{ escapes to a literal { in a resolved string setting', () => {
    writeConfig('{ "http": { "trustProxy": "literal {{not-a-real-token" } }');
    expect(loadInstanceConfig().http.trustProxy).toBe(
      'literal {not-a-real-token',
    );
  });

  it('a padded (non-empty, non-trimmed) literal file value is normalized the same way the env fallback already is', () => {
    // Pins the trim-asymmetry fix: resolveNullableString's file branch used
    // to return the untrimmed value for anything non-blank, while the
    // env-fallback branch always trimmed — the same setting could carry
    // padding or not depending purely on which source set it.
    writeConfig(
      `{ "defaults": { "selector": "  system:openai:gpt-5.4-mini  " }, ${modelFixtureJson('system:openai:gpt-5.4-mini')} }`,
    );
    expect(loadInstanceConfig().defaults.selector).toBe(
      'system:openai:gpt-5.4-mini',
    );
  });

  it('a padded literal value on another nullable-string setting (http.trustProxy) is normalized too', () => {
    writeConfig('{ "http": { "trustProxy": " 1 " } }');
    expect(loadInstanceConfig().http.trustProxy).toBe('1');
  });
});

describe('loadInstanceConfig — quota wait cap', () => {
  it('defaults to eight days and accepts a whole-value numeric token', () => {
    writeConfig('{}');
    expect(loadInstanceConfig().runs.quotaWaitMaxSeconds).toBe(691_200);

    process.env.QUOTA_WAIT_MAX_SECONDS_TEST = '123456';
    writeConfig(
      '{ "runs": { "quotaWaitMaxSeconds": "{env:QUOTA_WAIT_MAX_SECONDS_TEST}" } }',
    );
    expect(loadInstanceConfig().runs.quotaWaitMaxSeconds).toBe(123_456);
    delete process.env.QUOTA_WAIT_MAX_SECONDS_TEST;
  });

  it.each(['null', '0', '-1', '1.5'])('rejects %s', (value) => {
    writeConfig(`{ "runs": { "quotaWaitMaxSeconds": ${value} } }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
  });

  it('does not expose an interpolated secret in numeric resolution errors', () => {
    process.env.QUOTA_WAIT_MAX_SECONDS_SECRET = 'not-a-number-secret';
    writeConfig(
      '{ "runs": { "quotaWaitMaxSeconds": "{env:QUOTA_WAIT_MAX_SECONDS_SECRET}" } }',
    );
    let message = '';

    try {
      loadInstanceConfig();
    } catch (error) {
      message = errorMessage(error);
    } finally {
      delete process.env.QUOTA_WAIT_MAX_SECONDS_SECRET;
    }

    expect(message).toMatch(/runs\.quotaWaitMaxSeconds/);
    expect(message).not.toContain('not-a-number-secret');
  });
});

describe('loadInstanceConfig — opt-in Run limits (opt-in-run-limits D1)', () => {
  it('resolves both limits to null when the file omits them', () => {
    writeConfig('{ "tools": {} }');
    const config = loadInstanceConfig();
    expect(config.runs.timeoutSeconds).toBeNull();
    expect(config.tools.maxStepsPerRun).toBeNull();
  });

  it('resolves an explicit null and an empty-resolving token to null', () => {
    writeConfig(`{
      "runs": { "timeoutSeconds": null },
      "tools": { "maxStepsPerRun": null },
    }`);
    expect(loadInstanceConfig().runs.timeoutSeconds).toBeNull();
    expect(loadInstanceConfig().tools.maxStepsPerRun).toBeNull();

    // The shipped example's own token: an unset env var resolves to an empty
    // string, which must read as "no limit" rather than a parse failure.
    writeConfig(`{
      "runs": { "timeoutSeconds": "{env:RUN_TIMEOUT_SECONDS:-}" },
      "tools": { "maxStepsPerRun": "{env:EMPTY_TOKEN:-}" },
    }`);
    const fromTokens = loadInstanceConfig();
    expect(fromTokens.runs.timeoutSeconds).toBeNull();
    expect(fromTokens.tools.maxStepsPerRun).toBeNull();
  });

  it.each([
    ['{ "runs": { "timeoutSeconds": 2.5 } }', /runs\/timeoutSeconds/],
    ['{ "tools": { "maxStepsPerRun": -1 } }', /tools\/maxStepsPerRun/],
    ['{ "tools": { "maxStepsPerRun": 1.5 } }', /tools\/maxStepsPerRun/],
  ])('fails startup naming the path for %s', (config, path) => {
    writeConfig(config);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(path);
  });

  it('fails startup naming the path when a budget is at or above the execution ceiling', () => {
    // A budget the ceiling would silently truncate is a budget the operator
    // would believe applies and it would not.
    writeConfig(
      `{ "runs": { "timeoutSeconds": ${RUN_EXECUTION_CEILING_SECONDS} } }`,
    );
    expect(() => loadInstanceConfig()).toThrow(/runs\.timeoutSeconds/);
    expect(() => loadInstanceConfig()).toThrow(
      new RegExp(String(RUN_EXECUTION_CEILING_SECONDS)),
    );

    writeConfig(
      '{ "runs": { "timeoutSeconds": "{env:RUN_TIMEOUT_SECONDS_SRC}" } }',
    );
    process.env.RUN_TIMEOUT_SECONDS_SRC = '90000';
    expect(() => loadInstanceConfig()).toThrow(/runs\.timeoutSeconds/);
    delete process.env.RUN_TIMEOUT_SECONDS_SRC;
  });

  it('accepts the largest budget below the ceiling', () => {
    writeConfig(
      `{ "runs": { "timeoutSeconds": ${RUN_EXECUTION_CEILING_SECONDS - 1} } }`,
    );
    expect(loadInstanceConfig().runs.timeoutSeconds).toBe(
      RUN_EXECUTION_CEILING_SECONDS - 1,
    );
  });
});

describe('loadInstanceConfig — tools.* (openspec/changes/tool-calling-loop)', () => {
  it('fails startup naming tools.nativeExecutorId and machines.local as its replacement (host-as-machine D3)', () => {
    writeConfig('{ "tools": { "nativeExecutorId": "personal-host-a" } }');

    expect(() => loadInstanceConfig()).toThrow(
      'tools.nativeExecutorId was removed. Declare this host as a machines.hosts entry named "personal-host-a" and set machines.local to it, so existing bindings keep resolving.',
    );
  });

  it('fails startup for the removed field whatever it holds, including a Machine-shaped value or an empty one', () => {
    for (const value of ['machine:devl', '']) {
      writeConfig(
        `{ "tools": { "nativeExecutorId": ${JSON.stringify(value)} } }`,
      );

      expect(() => loadInstanceConfig()).toThrow(
        /tools\.nativeExecutorId was removed/,
      );
    }
  });

  it('refuses tools.allowed as an unknown key, whatever its value', () => {
    for (const body of [
      '{ "tools": { "allowed": [] } }',
      '{ "tools": { "allowed": ["search_conversations"] } }',
      '{ "tools": { "allowed": null } }',
    ]) {
      writeConfig(body);
      expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
      expect(() => loadInstanceConfig()).toThrow(/allowed/);
      expect(() => loadInstanceConfig()).not.toThrow(/was removed/);
    }
  });

  it('defaults tools.permissionModes to default when omitted', () => {
    expect(loadInstanceConfig().tools.permissionModes).toEqual(['default']);
  });

  it.each([
    { label: 'empty', value: [] },
    { label: 'missing default', value: ['bypass'] },
    { label: 'unknown value', value: ['default', 'write'] },
    { label: 'duplicate', value: ['default', 'default'] },
    { label: 'non-string', value: [123] },
    { label: 'interpolation token', value: ['default', '{env:X}'] },
  ])('rejects tools.permissionModes ($label)', ({ value }) => {
    writeConfig(`{ "tools": { "permissionModes": ${JSON.stringify(value)} } }`);

    try {
      loadInstanceConfig();
      throw new Error('expected tools.permissionModes to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(InstanceConfigError);
      expect(errorMessage(error).replaceAll('/', '.')).toContain(
        'tools.permissionModes',
      );
    }
  });

  it.each([
    { value: ['default'], expected: ['default'] },
    {
      value: ['default', 'bypass'],
      expected: ['default', 'bypass'],
    },
  ])('resolves enabled permission modes in order', ({ value, expected }) => {
    writeConfig(`{ "tools": { "permissionModes": ${JSON.stringify(value)} } }`);
    expect(loadInstanceConfig().tools.permissionModes).toEqual(expected);
  });

  it('Read-only is enabled explicitly', () => {
    writeConfig(
      '{ "tools": { "permissionModes": ["default", "read-only", "bypass"] } }',
    );
    expect(loadInstanceConfig().tools.permissionModes).toEqual([
      'default',
      'read-only',
      'bypass',
    ]);
  });

  it('resolves tools.promptFiles into an id -> path map', () => {
    writeConfig(
      '{ "tools": { "promptFiles": { "bash": "prompts/bash.md", "read": "/etc/stead/read.md" } } }',
    );
    expect(loadInstanceConfig().tools.promptFiles).toEqual({
      bash: 'prompts/bash.md',
      read: '/etc/stead/read.md',
    });
  });

  it('threads a null promptFiles entry through as a packaged-default fallthrough signal', () => {
    writeConfig(
      '{ "tools": { "promptFiles": { "bash": null, "read": "prompts/read.md" } } }',
    );
    expect(loadInstanceConfig().tools.promptFiles).toEqual({
      bash: null,
      read: 'prompts/read.md',
    });
  });

  it('leaves tools.promptFiles empty when the file omits it', () => {
    writeConfig('{ "tools": {} }');
    expect(loadInstanceConfig().tools.promptFiles).toEqual({});
    writeConfig('{ "tools": { "promptFiles": {} } }');
    expect(loadInstanceConfig().tools.promptFiles).toEqual({});
  });

  it('rejects a malformed tools.promptFiles at the schema boundary', () => {
    // Shape, key, and value constraints are the closed config schema's job —
    // the resolver only narrows what the schema already accepted.
    for (const body of [
      '{ "tools": { "promptFiles": ["bash.md"] } }',
      '{ "tools": { "promptFiles": { "": "bash.md" } } }',
      '{ "tools": { "promptFiles": { "bash": 7 } } }',
      '{ "tools": { "promptFiles": { "bash": "" } } }',
    ]) {
      writeConfig(body);
      expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
      expect(() => loadInstanceConfig()).toThrow(/\/tools\/promptFiles/);
    }
  });

  it('offers every registered tool whose prerequisite is configured', () => {
    writeConfig('{ "tools": {} }');
    const allowed = loadInstanceConfig().tools.allowed;
    expect(allowed).toEqual(
      expect.arrayContaining(['search_conversations', 'wait']),
    );
    // Prerequisites missing: omitted, not a startup failure.
    expect(allowed).not.toContain('web_search');
    expect(allowed).not.toContain('knowledge_search');
    expect(allowed).not.toContain('read');
    expect(allowed).not.toContain('bash');
  });

  it('hides a tool whose permission value is false and keeps no group for it', () => {
    writeConfig(
      '{ "tools": { "permissions": { "search_conversations": false } } }',
    );
    const config = loadInstanceConfig();
    expect(config.tools.allowed).toContain('wait');
    expect(config.tools.allowed).not.toContain('search_conversations');
    expect(config.tools.permissions).not.toHaveProperty('search_conversations');
  });

  it('hides a tool whose permission group has a whole-tool reject', () => {
    writeConfig(
      '{ "tools": { "permissions": { "search_conversations": { "allow": true, "reject": true } } } }',
    );
    const config = loadInstanceConfig();
    expect(config.tools.allowed).not.toContain('search_conversations');
    expect(config.tools.permissions).toHaveProperty('search_conversations');
  });

  it('keeps a tool offered when its group only has a clause reject', () => {
    writeConfig(
      '{ "tools": { "permissions": { "search_conversations": { "allow": true, "reject": [{ "field": "query", "literal": "x" }] } } } }',
    );
    expect(loadInstanceConfig().tools.allowed).toContain(
      'search_conversations',
    );
  });

  it('keeps a stale conversation_read permission group inert', () => {
    writeConfig(
      '{ "tools": { "permissions": { "conversation_read": { "allow": true } } } }',
    );
    const config = loadInstanceConfig();
    expect(config.tools.allowed).not.toContain('conversation_read');
    expect(config.tools.permissions).toHaveProperty('conversation_read');
  });

  it('resolves maxStepsPerRun / callTimeoutSeconds overrides from the file', () => {
    writeConfig(
      '{ "tools": { "maxStepsPerRun": 3, "callTimeoutSeconds": 5 } }',
    );
    const config = loadInstanceConfig();
    expect(config.tools.maxStepsPerRun).toBe(3);
    expect(config.tools.callTimeoutSeconds).toBe(5);
  });

  it('rejects a non-positive-integer maxStepsPerRun (same numeric bound as runs.*)', () => {
    writeConfig('{ "tools": { "maxStepsPerRun": 0 } }');
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
  });

  it('rejects an unknown key under tools (strict schema)', () => {
    writeConfig('{ "tools": { "allowedd": [] } }');
    expect(() => loadInstanceConfig()).toThrow(/allowedd/);
  });
});

describe('loadInstanceConfig — tools.grep bounds (grep-scan-throughput D1)', () => {
  const UNSET = {
    maxFilesExamined: null,
    maxEntriesListed: null,
    maxBytesRead: null,
    maxFileBytes: null,
  };

  it('sets no bound when the object or every field is absent or null', () => {
    writeConfig('{ "tools": {} }');
    expect(loadInstanceConfig().tools.grep).toEqual(UNSET);

    writeConfig('{ "tools": { "grep": null } }');
    expect(loadInstanceConfig().tools.grep).toEqual(UNSET);

    writeConfig(`{
      "tools": {
        "grep": {
          "maxFilesExamined": null,
          "maxEntriesListed": null,
          "maxBytesRead": null,
          "maxFileBytes": null
        }
      }
    }`);
    expect(loadInstanceConfig().tools.grep).toEqual(UNSET);
  });

  it('leaves an absent field unset while its siblings are set', () => {
    writeConfig('{ "tools": { "grep": { "maxBytesRead": 33554432 } } }');
    expect(loadInstanceConfig().tools.grep).toEqual({
      ...UNSET,
      maxBytesRead: 33_554_432,
    });
    writeConfig(
      '{ "tools": { "grep": { "maxFileBytes": "{env:IC_GREP_UNSET:-}" } } }',
    );
    expect(loadInstanceConfig().tools.grep).toEqual(UNSET);
  });

  it('takes each bound from the file and from interpolation tokens', () => {
    writeConfig(`{
      "tools": {
        "grep": {
          "maxFilesExamined": 5000,
          "maxEntriesListed": "{env:IC_GREP_ENTRIES}",
          "maxBytesRead": 33554432,
          "maxFileBytes": "{env:IC_GREP_FILE_BYTES:-1048576}"
        }
      }
    }`);
    expect(loadInstanceConfig({ IC_GREP_ENTRIES: '20000' }).tools.grep).toEqual(
      {
        maxFilesExamined: 5000,
        maxEntriesListed: 20_000,
        maxBytesRead: 33_554_432,
        maxFileBytes: 1_048_576,
      },
    );
  });

  it('refuses a bound that resolves to zero, naming the field', () => {
    writeConfig(
      '{ "tools": { "grep": { "maxFilesExamined": "{env:IC_GREP_FILES}" } } }',
    );
    expect(() => loadInstanceConfig({ IC_GREP_FILES: '0' })).toThrow(
      'tools.grep.maxFilesExamined: must be a positive integer',
    );
  });

  it('refuses a negative or fractional literal, naming the field', () => {
    writeConfig('{ "tools": { "grep": { "maxEntriesListed": -1 } } }');
    expect(() => loadInstanceConfig()).toThrow(/tools\/grep\/maxEntriesListed/);
    writeConfig('{ "tools": { "grep": { "maxEntriesListed": 1.5 } } }');
    expect(() => loadInstanceConfig()).toThrow(/tools\/grep\/maxEntriesListed/);
  });

  it('refuses an unknown grep field, naming the path', () => {
    writeConfig('{ "tools": { "grep": { "deadlineSeconds": 5 } } }');
    expect(() => loadInstanceConfig()).toThrow(/tools\/grep\/deadlineSeconds/);
  });
});

describe('loadInstanceConfig — tools.artifacts bound (tool-result-artifacts D13)', () => {
  it('applies the 8 MiB default when the object is absent', () => {
    writeConfig('{ "tools": {} }');

    expect(loadInstanceConfig().tools.artifacts).toEqual({
      maxBytes: 8_388_608,
    });
    writeConfig('{ "tools": { "artifacts": null } }');
    expect(loadInstanceConfig().tools.artifacts).toEqual({
      maxBytes: 8_388_608,
    });
  });

  it('takes the bound from the file and from an interpolation token', () => {
    writeConfig('{ "tools": { "artifacts": { "maxBytes": 262144 } } }');
    expect(loadInstanceConfig().tools.artifacts).toEqual({
      maxBytes: 262_144,
    });

    writeConfig(
      '{ "tools": { "artifacts": { "maxBytes": "{env:IC_ARTIFACT_BYTES}" } } }',
    );
    expect(
      loadInstanceConfig({ IC_ARTIFACT_BYTES: '1048576' }).tools.artifacts,
    ).toEqual({ maxBytes: 1_048_576 });
  });

  it('fails startup below the 128 KiB floor, naming the path', () => {
    writeConfig('{ "tools": { "artifacts": { "maxBytes": 4096 } } }');
    expect(() => loadInstanceConfig()).toThrow(
      /tools[./]artifacts[./]maxBytes/,
    );

    // A token is outside the JSON Schema's integer bounds, so this one reaches
    // the loader's own floor.
    writeConfig(
      '{ "tools": { "artifacts": { "maxBytes": "{env:IC_ARTIFACT_BYTES}" } } }',
    );
    expect(() => loadInstanceConfig({ IC_ARTIFACT_BYTES: '4096' })).toThrow(
      'tools.artifacts.maxBytes: must be an integer >= 131072',
    );
  });

  it('refuses a value above the 256 MiB ceiling, naming the path', () => {
    writeConfig('{ "tools": { "artifacts": { "maxBytes": 268435457 } } }');
    expect(() => loadInstanceConfig()).toThrow(
      /tools[./]artifacts[./]maxBytes/,
    );

    writeConfig(
      '{ "tools": { "artifacts": { "maxBytes": "{env:IC_ARTIFACT_BYTES}" } } }',
    );
    expect(() =>
      loadInstanceConfig({ IC_ARTIFACT_BYTES: '268435457' }),
    ).toThrow('tools.artifacts.maxBytes: must be an integer <= 268435456');

    writeConfig(
      '{ "tools": { "artifacts": { "maxBytes": "{env:IC_ARTIFACT_BYTES}" } } }',
    );
    expect(
      loadInstanceConfig({ IC_ARTIFACT_BYTES: '268435456' }).tools.artifacts,
    ).toEqual({ maxBytes: 268_435_456 });
  });

  it('refuses a fraction and an unknown field, naming the path', () => {
    writeConfig('{ "tools": { "artifacts": { "maxBytes": 1.5 } } }');
    expect(() => loadInstanceConfig()).toThrow(
      /tools[./]artifacts[./]maxBytes/,
    );

    writeConfig('{ "tools": { "artifacts": { "maxByte": 200000 } } }');
    expect(() => loadInstanceConfig()).toThrow(/tools[./]artifacts[./]maxByte/);
  });
});

describe('loadInstanceConfig — tools.bash (machine-daemon)', () => {
  it('defaults the foreground wait bound', () => {
    writeConfig('{ "tools": { "bash": {} } }');
    expect(loadInstanceConfig().tools.bash).toEqual({
      backgroundAfterSeconds: 120,
    });
  });

  it('refuses an unknown key, naming the path', () => {
    writeConfig('{ "tools": { "bash": { "timeoutSeconds": 5 } } }');
    expect(() => loadInstanceConfig()).toThrow(
      /tools[./]bash[./]timeoutSeconds/,
    );
  });
});

describe('loadInstanceConfig — tools.jobs.maxSeconds', () => {
  it.each(['{}', '{"tools":{"jobs":null}}', '{"tools":{"jobs":{}}}'])(
    'defaults to 7200 for %s',
    (text) => {
      writeConfig(text);
      expect(loadInstanceConfig().tools.jobs).toEqual({
        maxSeconds: 7200,
        allowUnlimited: false,
      });
    },
  );
  it('accepts the floor and an interpolation token', () => {
    writeConfig('{"tools":{"jobs":{"maxSeconds":60}}}');
    expect(loadInstanceConfig().tools.jobs.maxSeconds).toBe(60);
    writeConfig('{"tools":{"jobs":{"maxSeconds":"{env:IC_LIFETIME}"}}}');
    expect(
      loadInstanceConfig({ IC_LIFETIME: '9000' }).tools.jobs.maxSeconds,
    ).toBe(9000);
  });
  it.each([0, 10, 59, -1, 60.5, 8_000_000_001, 9_007_199_254_740_992])(
    'refuses %s naming the path',
    (value) => {
      writeConfig(`{"tools":{"jobs":{"maxSeconds":${value}}}}`);
      expect(() => loadInstanceConfig()).toThrow(/tools[./]jobs[./]maxSeconds/);
    },
  );
  it.each(['59', '60.5', '9007199254740993'])(
    'refuses unusable token value %s',
    (value) => {
      writeConfig('{"tools":{"jobs":{"maxSeconds":"{env:IC_LIFETIME}"}}}');
      expect(() => loadInstanceConfig({ IC_LIFETIME: value })).toThrow(
        'tools.jobs.maxSeconds',
      );
    },
  );
  it('refuses a token that resolves to an empty value as a user error', () => {
    writeConfig('{"tools":{"jobs":{"maxSeconds":"{env:IC_LIFETIME}"}}}');
    expect(() => loadInstanceConfig({ IC_LIFETIME: '' })).toThrow(
      /tools[./]jobs[./]maxSeconds/,
    );
    expect(() => loadInstanceConfig({ IC_LIFETIME: '' })).not.toThrow(
      /internal error/,
    );
  });
  it('refuses unknown keys', () => {
    writeConfig('{"tools":{"jobs":{"timeoutSeconds":60}}}');
    expect(() => loadInstanceConfig()).toThrow(
      /tools[./]jobs[./]timeoutSeconds/,
    );
  });
  it('accepts an explicit allowUnlimited and refuses other representations', () => {
    writeConfig('{"tools":{"jobs":{"allowUnlimited":true}}}');
    expect(loadInstanceConfig().tools.jobs.allowUnlimited).toBe(true);
    writeConfig('{"tools":{"jobs":{"allowUnlimited":false}}}');
    expect(loadInstanceConfig().tools.jobs.allowUnlimited).toBe(false);
    writeConfig('{"tools":{"jobs":{"allowUnlimited":"true"}}}');
    expect(() => loadInstanceConfig()).toThrow(
      /tools[./]jobs[./]allowUnlimited/,
    );
  });
});

describe('loadInstanceConfig — tools.bash.backgroundAfterSeconds', () => {
  it('defaults to 120 and takes a file value or a token', () => {
    writeConfig('{ "tools": { "bash": {} } }');
    expect(loadInstanceConfig().tools.bash.backgroundAfterSeconds).toBe(120);
    writeConfig('{ "tools": { "bash": { "backgroundAfterSeconds": 30 } } }');
    expect(loadInstanceConfig().tools.bash.backgroundAfterSeconds).toBe(30);
    writeConfig(
      '{ "tools": { "bash": { "backgroundAfterSeconds": "{env:IC_BG}" } } }',
    );
    expect(
      loadInstanceConfig({ IC_BG: '45' }).tools.bash.backgroundAfterSeconds,
    ).toBe(45);
  });

  it.each([null, 0, -1, 1.5, 9_007_199_254_740_992])(
    'refuses %s, naming the path',
    (value) => {
      writeConfig(
        `{ "tools": { "bash": { "backgroundAfterSeconds": ${value} } } }`,
      );
      expect(() => loadInstanceConfig()).toThrow(
        /tools[./]bash[./]backgroundAfterSeconds/,
      );
    },
  );

  it('refuses a token that resolves to an unusable value', () => {
    writeConfig(
      '{ "tools": { "bash": { "backgroundAfterSeconds": "{env:IC_BG}" } } }',
    );

    for (const value of ['0', '2.5', '9007199254740993'])
      expect(() => loadInstanceConfig({ IC_BG: value })).toThrow(
        'tools.bash.backgroundAfterSeconds',
      );
  });

  it('refuses an unknown key under tools.bash, naming the path', () => {
    writeConfig('{ "tools": { "bash": { "timeoutSeconds": 5 } } }');
    expect(() => loadInstanceConfig()).toThrow(
      /tools[./]bash[./]timeoutSeconds/,
    );
  });
});

describe('loadInstanceConfig — tools.webAdapters', () => {
  type RewriteOverrides = Partial<{
    readonly use: string;
    readonly hosts: Array<string>;
    readonly pathPattern: string;
    readonly target: string;
    readonly headers: Record<string, never>;
  }>;

  function rewrite(overrides: RewriteOverrides = {}) {
    return {
      use: 'rewrite',
      hosts: ['x.com'],
      target: 'https://x.pcstyle.dev{path}',
      ...overrides,
    };
  }

  type WebAdaptersInput =
    | string
    | boolean
    | null
    | Array<WebAdaptersInput>
    | { [key: string]: WebAdaptersInput };

  function configure(webAdapters: WebAdaptersInput): void {
    writeConfig(JSON.stringify({ tools: { webAdapters } }));
  }

  function resolvedIds(): Array<string> {
    return loadInstanceConfig().tools.webAdapters.map((adapter) => adapter.id);
  }

  function loadError(): string {
    try {
      loadInstanceConfig();
    } catch (error) {
      return errorMessage(error);
    }

    throw new Error('expected the configuration to fail');
  }

  it('enables every built-in adapter, in code order, when absent', () => {
    const adapters = loadInstanceConfig().tools.webAdapters;

    expect(adapters.map((adapter) => adapter.id)).toEqual([
      ...builtInWebAdapterNames(),
    ]);
    expect(adapters.map((adapter) => adapter.use)).toEqual([
      ...builtInWebAdapterNames(),
    ]);
    expect(adapters).toContainEqual({
      id: 'discourse',
      use: 'discourse',
      hosts: DEFAULT_DISCOURSE_HOSTS,
    });
  });

  it('keeps all 18 built-in adapters on for an empty object', () => {
    configure({});
    expect(loadInstanceConfig().tools.webAdapters).toEqual(
      resolveBuiltInWebAdapters(),
    );
    expect(resolvedIds()).toHaveLength(18);
  });

  it('resolves false to no adapter at all', () => {
    configure(false);
    expect(loadInstanceConfig().tools.webAdapters).toEqual([]);
  });

  it('rejects true for the whole family', () => {
    configure(true);
    expect(() => loadInstanceConfig()).toThrow(/\/tools\/webAdapters/);
  });

  it('rejects the old array shape', () => {
    configure([{ id: 'npm', use: 'npm' }]);
    expect(() => loadInstanceConfig()).toThrow(/\/tools\/webAdapters/);
    configure([]);
    expect(() => loadInstanceConfig()).toThrow(/\/tools\/webAdapters/);
  });

  it('turns off exactly the built-ins set to false', () => {
    configure({ linkedin: false, npm: false });

    expect(resolvedIds()).toEqual(
      builtInWebAdapterNames().filter(
        (name) => name !== 'linkedin' && name !== 'npm',
      ),
    );
  });

  it('keeps a built-in set to true', () => {
    configure({ npm: true });

    expect(loadInstanceConfig().tools.webAdapters).toEqual(
      resolveBuiltInWebAdapters(),
    );
  });

  it('turns each built-in off with false', () => {
    // Read at run time: the features install after the file is collected.
    for (const name of builtInWebAdapterNames()) {
      configure({ [name]: false });

      expect(resolvedIds()).toEqual(
        builtInWebAdapterNames().filter((builtIn) => builtIn !== name),
      );
    }
  });

  it('rejects a settings object on a built-in that takes none', () => {
    configure({ npm: {} });
    expect(() => loadInstanceConfig()).toThrow(/\/tools\/webAdapters\/npm/);
    configure({ linkedin: { hosts: ['www.linkedin.com'] } });
    expect(() => loadInstanceConfig()).toThrow(
      /\/tools\/webAdapters\/linkedin/,
    );
  });

  it.each([true, {}])('turns github on without a token for %j', (value) => {
    configure({ github: value });

    expect(loadInstanceConfig().tools.webAdapters).toContainEqual({
      id: 'github',
      use: 'github',
    });
  });

  it('resolves a GitHub token from an environment interpolation', () => {
    process.env.GITHUB_READ_TOKEN = '  github-env-token  ';
    configure({ github: { token: '{env:GITHUB_READ_TOKEN}' } });

    expect(loadInstanceConfig().tools.webAdapters).toContainEqual({
      id: 'github',
      use: 'github',
      token: 'github-env-token',
    });
  });

  it('rejects a literal GitHub token without echoing it', () => {
    const literalToken = 'literal-github-token';
    configure({ github: { token: literalToken } });

    const message = loadError();
    expect(message).toContain('tools.webAdapters.github.token');
    expect(message).not.toContain(literalToken);
  });

  it('rejects an empty GitHub token resolution', () => {
    process.env.EMPTY_TOKEN = '';
    configure({ github: { token: '{env:EMPTY_TOKEN}' } });

    expect(loadError()).toContain('tools.webAdapters.github.token');
  });

  it('rejects unknown GitHub settings', () => {
    configure({ github: { headers: {} } });
    expect(() => loadInstanceConfig()).toThrow(
      /\/tools\/webAdapters\/github\/headers/,
    );
  });

  it.each([true, {}])(
    'keeps the default Discourse forum list for %j',
    (value) => {
      configure({ discourse: value });

      expect(loadInstanceConfig().tools.webAdapters).toContainEqual({
        id: 'discourse',
        use: 'discourse',
        hosts: DEFAULT_DISCOURSE_HOSTS,
      });
    },
  );

  it('replaces the default Discourse forum list', () => {
    configure({ discourse: { hosts: ['meta.discourse.org'] } });

    expect(loadInstanceConfig().tools.webAdapters).toContainEqual({
      id: 'discourse',
      use: 'discourse',
      hosts: ['meta.discourse.org'],
    });
  });

  it('rejects a Discourse host that is not canonical', () => {
    configure({ discourse: { hosts: ['Meta.Discourse.org'] } });
    expect(loadError()).toContain('tools.webAdapters.discourse.hosts[0]');
  });

  it('rejects an empty Discourse host list', () => {
    configure({ discourse: { hosts: [] } });
    expect(() => loadInstanceConfig()).toThrow(
      /\/tools\/webAdapters\/discourse\/hosts/,
    );
  });

  it('declares a rewrite before the enabled built-ins, in file order', () => {
    configure({
      github: {},
      x: rewrite({ pathPattern: '^/[^/]+/status/\\d+$' }),
      luma: false,
      mirror: rewrite({ hosts: ['y.com'] }),
    });

    const adapters = loadInstanceConfig().tools.webAdapters;

    expect(adapters.slice(0, 2)).toStrictEqual([
      {
        id: 'x',
        use: 'rewrite',
        hosts: ['x.com'],
        pathPattern: '^/[^/]+/status/\\d+$',
        target: 'https://x.pcstyle.dev{path}',
      },
      {
        id: 'mirror',
        use: 'rewrite',
        hosts: ['y.com'],
        target: 'https://x.pcstyle.dev{path}',
      },
    ]);
    expect(adapters.slice(2).map((adapter) => adapter.id)).toEqual(
      builtInWebAdapterNames().filter((name) => name !== 'luma'),
    );
  });

  it('keeps a declared rewrite when every built-in is off', () => {
    configure({
      ...Object.fromEntries(
        builtInWebAdapterNames().map((name) => [name, false]),
      ),
      x: rewrite(),
    });

    expect(resolvedIds()).toEqual(['x']);
  });

  it.each([false, true])(
    'rejects %j under a name that is not built in, naming the key',
    (value) => {
      configure({ linkdin: value });
      expect(loadError()).toBe(
        'tools.webAdapters.linkdin: linkdin is not a built-in adapter name; declare an adapter with an object that sets use to "rewrite"',
      );
    },
  );

  it('rejects a declaration without use', () => {
    configure({
      x: { hosts: ['x.com'], target: 'https://x.pcstyle.dev{path}' },
    });
    expect(() => loadInstanceConfig()).toThrow(
      /\/tools\/webAdapters\/x: must have required property 'use'/,
    );
  });

  it('rejects a use value other than rewrite', () => {
    configure({ x: rewrite({ use: 'github' }) });
    expect(() => loadInstanceConfig()).toThrow(/\/tools\/webAdapters\/x\/use/);
  });

  it.each(['github', 'linkedin'])(
    'rejects use on the built-in name %s, naming the key',
    (name) => {
      configure({ [name]: rewrite() });
      expect(loadError()).toBe(
        `tools.webAdapters.${name}: ${name} is a built-in adapter name and takes no use; declare your adapter under another name`,
      );
    },
  );

  it('rejects the old disabled and rewrites keys', () => {
    configure({ disabled: ['linkedin'] });
    expect(loadError()).toContain('tools.webAdapters.disabled');
    configure({
      rewrites: { x: { hosts: ['x.com'], target: 'https://m.test{path}' } },
    });
    expect(() => loadInstanceConfig()).toThrow(
      /\/tools\/webAdapters\/rewrites/,
    );
  });

  it.each(['1x', 'a'.repeat(57), 'x.y', '{env:ADAPTER_ID}'])(
    'rejects the declared name %s',
    (name) => {
      configure({ [name]: rewrite() });
      expect(() => loadInstanceConfig()).toThrow(/\/tools\/webAdapters/);
    },
  );

  it('accepts a declared name of 56 characters', () => {
    const name = `a${'b'.repeat(55)}`;
    configure({ [name]: rewrite() });
    expect(resolvedIds()[0]).toBe(name);
  });

  it('rejects unknown rewrite fields', () => {
    configure({ x: rewrite({ headers: {} }) });
    expect(() => loadInstanceConfig()).toThrow(
      /\/tools\/webAdapters\/x\/headers/,
    );
  });

  it.each([
    ['hosts', { hosts: ['{env:HOST}'] }],
    ['target', { target: 'https://example.test/{env:HOST}' }],
    ['pathPattern', { pathPattern: '{env:HOST}' }],
  ])('rejects interpolation syntax in rewrite %s', (field, override) => {
    configure({ x: rewrite(override) });
    expect(loadError()).toContain(`tools.webAdapters.x.${field}`);
  });

  it.each(['X.com', 'x.com:443', 'x.com.', 'Stryker was here!'])(
    'rejects non-canonical rewrite host %s',
    (host) => {
      configure({ x: rewrite({ hosts: [host] }) });
      expect(loadError()).toContain('tools.webAdapters.x.hosts[0]');
    },
  );

  it.each([String.raw`^(a)\1$`, 'a'.repeat(4097)])(
    'rejects invalid or over-limit rewrite pathPattern %s',
    (pathPattern) => {
      configure({ x: rewrite({ pathPattern }) });
      expect(() => loadInstanceConfig()).toThrow(/pathPattern/);
    },
  );

  it('wraps an invalid pathPattern as an InstanceConfigError', () => {
    configure({ x: rewrite({ pathPattern: String.raw`^(a)\1$` }) });
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
  });

  it('rejects an invalid rewrite target at boot', () => {
    configure({ x: rewrite({ target: 'file:///tmp/x' }) });
    expect(loadError()).toContain('tools.webAdapters.x.target');
  });
});

describe('loadInstanceConfig — mcpServers (add-streamable-http-mcp-tools 4.1–4.3)', () => {
  it('defaults the server map to empty when mcpServers is absent', () => {
    expect(loadInstanceConfig().mcpServers).toEqual({});
  });

  it.each(['http', 'streamable-http'] as const)(
    'maps the %s alias to Streamable HTTP and protects interpolated and credential values',
    (type) => {
      const secretFile = path.join(tmpDir, 'mcp-token.secret');
      writeFileSync(secretFile, 'path-token');
      writeConfig(`{
        "mcpServers": {
          "Web_Server-1": {
            "type": ${JSON.stringify(type)},
            "url": "https://example.test/mcp?key={env:MCP_URL_KEY}",
            "headers": {
              "Authorization": "Bearer {env:MCP_TOKEN}",
              "X-Path-Token": "{path:${secretFile.replaceAll('\\', String.raw`\\`)}}",
              "X-MCP-Readonly": "true"
            }
          }
        }
      }`);

      expect(
        loadInstanceConfig({ MCP_TOKEN: 'env-token', MCP_URL_KEY: 'url-key' })
          .mcpServers,
      ).toEqual({
        'Web_Server-1': {
          type: 'streamable-http',
          url: 'https://example.test/mcp?key=url-key',
          headers: {
            Authorization: 'Bearer env-token',
            'X-Path-Token': 'path-token',
            'X-MCP-Readonly': 'true',
          },
          // A literal non-credential header value such as `true` is not a
          // secret: protecting it would redact every `true` in tool traffic.
          protectedValues: [
            'url-key',
            'env-token',
            'path-token',
            'Bearer env-token',
          ],
        },
      });
    },
  );

  it('retains __proto__ as an own enumerable header without giving resolved headers a prototype', () => {
    writeConfig(`{
      "mcpServers": {
        "web": {
          "type": "http",
          "url": "https://example.test/mcp",
          "headers": { "__proto__": "header-value" }
        }
      }
    }`);

    const web = loadInstanceConfig().mcpServers.web;
    expect(web.type).toBe('streamable-http');
    const headers = web.type === 'stdio' ? undefined : web.headers;
    expect(headers).toBeDefined();
    expect(Object.getPrototypeOf(headers)).toBeNull();
    expect(Object.hasOwn(headers!, '__proto__')).toBe(true);
    expect(Object.keys(headers!)).toContain('__proto__');
    expect(headers!.__proto__).toBe('header-value');
  });

  it('protects nothing for a remote with only literal non-credential headers', () => {
    writeConfig(`{
      "mcpServers": {
        "github": {
          "type": "http",
          "url": "https://example.test/mcp",
          "headers": { "X-MCP-Readonly": "true", "X-MCP-Lockdown": "true" }
        }
      }
    }`);

    expect(loadInstanceConfig().mcpServers.github).not.toHaveProperty(
      'protectedValues',
    );
  });

  it('protects an interpolated header secret in the trimmed form the transport sends', () => {
    writeConfig(`{
      "mcpServers": {
        "web": {
          "type": "http",
          "url": "https://example.test/mcp",
          "headers": { "X-Api-Key": "{env:MCP_TOKEN}" }
        }
      }
    }`);

    expect(
      loadInstanceConfig({ MCP_TOKEN: '  padded-secret  ' }).mcpServers.web,
    ).toMatchObject({ protectedValues: ['padded-secret'] });
  });

  it('rejects the noncanonical top-level servers alias', () => {
    writeConfig(`{
      "servers": {
        "web": { "type": "http", "url": "https://example.test/mcp" }
      }
    }`);

    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/servers/);
  });

  it('interpolates the private URL and stores only its resolved config value', () => {
    writeConfig(`{
      "mcpServers": {
        "web": { "type": "http", "url": "{env:MCP_URL}" }
      }
    }`);

    const web = loadInstanceConfig({ MCP_URL: 'https://example.test/mcp' })
      .mcpServers.web;

    expect(web.type === 'stdio' ? undefined : web.url).toBe(
      'https://example.test/mcp',
    );
  });

  it('rejects a resolved credential-bearing URL without disclosing it', () => {
    const secretUrl = 'https://user:secret@example.test/mcp';
    writeConfig(`{
      "mcpServers": {
        "web": { "type": "http", "url": "{env:MCP_URL}" }
      }
    }`);

    try {
      loadInstanceConfig({ MCP_URL: secretUrl });
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).toContain('mcpServers.web.url');
      expect(errorMessage(error)).not.toContain(secretUrl);
      expect(errorMessage(error)).not.toContain('secret');
    }
  });

  it('loads a stdio entry and derives protected values from its tokens only', () => {
    writeConfig(`{
      "mcpServers": {
        "local": {
          "type": "stdio",
          "command": "docker",
          "args": [
            "run", "-i", "--rm",
            "-e", "GITHUB_PERSONAL_ACCESS_TOKEN",
            "ghcr.io/github/github-mcp-server", "--read-only",
            "--vault", "/srv/data"
          ],
          "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "{env:GH_PAT}" },
          "cwd": "/opt/stead"
        }
      }
    }`);

    const local = loadInstanceConfig({ GH_PAT: 'ghp_secret_value' }).mcpServers
      .local;

    expect(local.type).toBe('stdio');

    if (local.type !== 'stdio') expect.unreachable('expected a stdio entry');

    expect(local.command).toBe('docker');
    expect(local.args).toContain('--read-only');
    expect(local.env?.GITHUB_PERSONAL_ACCESS_TOKEN).toBe('ghp_secret_value');
    expect(local.cwd).toBe('/opt/stead');

    // Only the interpolated value is protected. Literal args — including a
    // low-entropy path — must not be, or every tool call naming that path
    // would be refused and every result mentioning it corrupted.
    expect(local.protectedValues).toEqual(['ghp_secret_value']);
  });

  it('forwards an env variable named __proto__ instead of dropping it', () => {
    // The schema permits any non-empty variable name. Assigning this one into
    // a normal object reaches `Object.prototype`'s setter, so the variable
    // vanishes with no error anywhere for the operator to see.
    writeConfig(`{
      "mcpServers": {
        "odd": {
          "type": "stdio",
          "command": "odd-mcp",
          "env": { "__proto__": "literal-value" }
        }
      }
    }`);

    const odd = loadInstanceConfig({}).mcpServers.odd;

    if (odd.type !== 'stdio') expect.unreachable('expected a stdio entry');
    const { env } = odd;

    if (env === undefined) expect.unreachable('expected a declared env');

    expect(Object.hasOwn(env, '__proto__')).toBe(true);
    expect(env['__proto__']).toBe('literal-value');
  });

  it('protects only the substituted segment of a partly interpolated field', () => {
    writeConfig(`{
      "mcpServers": {
        "notes": {
          "type": "stdio",
          "command": "notes-mcp",
          "args": ["--auth", "Bearer {env:NOTES_KEY}"]
        }
      }
    }`);

    const notes = loadInstanceConfig({ NOTES_KEY: 'nk_9f8e' }).mcpServers.notes;

    if (notes.type !== 'stdio') expect.unreachable('expected a stdio entry');

    expect(notes.args).toEqual(['--auth', 'Bearer nk_9f8e']);
    // The token, not the whole argument: a server echoing the bare secret
    // must still be recognized.
    expect(notes.protectedValues).toEqual(['nk_9f8e']);
  });

  // A bare `oneOf` of two closed schemas reports both branches' failures, so a
  // typo'd stdio entry was told to add a `url`. The schema keys on `type` so
  // only the matching branch is validated.
  it('reports a stdio typo against the stdio branch only', () => {
    writeConfig(`{
      "mcpServers": {
        "local": { "type": "stdio", "command": "server", "shell": true }
      }
    }`);

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      const message = errorMessage(error);
      expect(message).toContain('shell');
      // Never advice from the wrong branch.
      expect(message).not.toContain('url');
      expect(message).not.toContain('streamable-http');
    }
  });

  it('applies server-name rules to a stdio entry', () => {
    writeConfig(`{
      "mcpServers": { "bad__name": { "type": "stdio", "command": "server" } }
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
  });

  it('fails a stdio interpolation without printing the value', () => {
    writeConfig(`{
      "mcpServers": {
        "local": {
          "type": "stdio",
          "command": "server",
          "env": { "TOKEN": "{env:MISSING_STDIO_SECRET}" }
        }
      }
    }`);

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).toContain('mcpServers.local.env.TOKEN');
      expect(errorMessage(error)).not.toContain('MISSING_STDIO_SECRET=');
    }
  });

  it.each([
    [
      'legacy SSE transport',
      '"type": "sse", "url": "https://example.test/mcp"',
    ],
    ['unknown transport', '"type": "ws", "url": "https://example.test/mcp"'],
    [
      'a stdio field on a remote entry',
      '"type": "http", "url": "https://example.test/mcp", "command": "server"',
    ],
    [
      'a remote field on a stdio entry',
      '"type": "stdio", "command": "server", "url": "https://example.test/mcp"',
    ],
    ['a stdio entry without a command', '"type": "stdio"'],
    ['an empty stdio command', '"type": "stdio", "command": ""'],
    [
      'a non-string stdio argument',
      '"type": "stdio", "command": "server", "args": [1]',
    ],
    [
      'an unknown stdio field',
      '"type": "stdio", "command": "server", "shell": true',
    ],
  ])('rejects %s', (_case, entry) => {
    writeConfig(`{ "mcpServers": { "web": { ${entry} } } }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/mcpServers/);
  });

  it.each([
    [
      'top-level properties',
      '{ "tools": {}, "tools": { "grep": null } }',
      'tools',
    ],
    [
      'server properties',
      '{ "mcpServers": { "web": { "type": "http", "url": "https://one.test/mcp" }, "web": { "type": "http", "url": "https://two.test/mcp" } } }',
      'mcpServers.web',
    ],
    [
      'nested header properties',
      '{ "mcpServers": { "web": { "type": "http", "url": "https://example.test/mcp", "headers": { "Authorization": "first", "Authorization": "second" } } } }',
      'mcpServers.web.headers.Authorization',
    ],
  ])('rejects duplicate JSONC %s before overwrite', (_case, source, path) => {
    writeConfig(source);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(path);
  });

  it('rejects ASCII-case-fold-colliding configured headers without values', () => {
    writeConfig(`{
      "mcpServers": {
        "web": {
          "type": "http",
          "url": "https://example.test/mcp",
          "headers": {
            "Authorization": "first-secret",
            "authorization": "second-secret"
          }
        }
      }
    }`);

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).toContain(
        'mcpServers.web.headers.Authorization',
      );
      expect(errorMessage(error)).toContain(
        'mcpServers.web.headers.authorization',
      );
      expect(errorMessage(error)).not.toContain('first-secret');
      expect(errorMessage(error)).not.toContain('second-secret');
    }
  });

  it.each([
    'accept',
    'CONTENT-TYPE',
    'Mcp-Protocol-Version',
    'mcp-session-id',
    'LAST-EVENT-ID',
  ])('rejects transport-owned header %s case-insensitively', (header) => {
    writeConfig(`{
      "mcpServers": {
        "web": {
          "type": "http",
          "url": "https://example.test/mcp",
          "headers": { ${JSON.stringify(header)}: "header-secret" }
        }
      }
    }`);

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).toContain(`mcpServers.web.headers.${header}`);
      expect(errorMessage(error)).not.toContain('header-secret');
    }
  });

  it.each([
    ['reserved separator', 'bad__server'],
    ['non-ASCII-safe character', 'bad/server'],
    ['empty name', ''],
    ['too long for a 64-character tool id', 's'.repeat(57)],
  ])('rejects a %s server name', (_case, serverId) => {
    writeConfig(`{
      "mcpServers": {
        ${JSON.stringify(serverId)}: {
          "type": "http",
          "url": "https://example.test/mcp"
        }
      }
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/mcpServers/);
  });

  it.each([
    ['relative URL', '/mcp'],
    ['unsupported scheme', 'ftp://example.test/mcp'],
    ['credential-bearing username', 'https://user@example.test/mcp'],
    ['credential-bearing password', 'https://user:password@example.test/mcp'],
  ])('rejects a %s without disclosing the URL', (_case, url) => {
    writeConfig(`{
      "mcpServers": {
        "web": { "type": "http", "url": ${JSON.stringify(url)} }
      }
    }`);

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).toContain('mcpServers.web.url');
      expect(errorMessage(error)).not.toContain(url);
    }
  });

  it.each([
    ['empty name', '{ "": "value" }'],
    ['empty value', '{ "X-Token": "" }'],
    ['interpolated empty value', '{ "X-Token": "{env:EMPTY_TOKEN:-}" }'],
  ])('rejects a header with %s', (_case, headers) => {
    writeConfig(`{
      "mcpServers": {
        "web": {
          "type": "http",
          "url": "https://example.test/mcp",
          "headers": ${headers}
        }
      }
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/mcpServers/);
  });

  it.each(['Bad Header', 'X:Bad', 'X\nInjected'])(
    'rejects invalid HTTP header name %j without disclosing its value',
    (header) => {
      writeConfig(`{
        "mcpServers": {
          "web": {
            "type": "http",
            "url": "https://example.test/mcp",
            "headers": { ${JSON.stringify(header)}: "header-secret" }
          }
        }
      }`);

      try {
        loadInstanceConfig();
        expect.unreachable('expected throw');
      } catch (error) {
        expect(error).toBeInstanceOf(InstanceConfigError);
        expect(errorMessage(error)).toContain('/mcpServers/web/headers');
        expect(errorMessage(error)).not.toContain('header-secret');
      }
    },
  );

  it('offers the namespace of a configured offline server', () => {
    writeConfig(`{
      "mcpServers": {
        "web": { "type": "http", "url": "https://offline.test/mcp" }
      }
    }`);
    const { allowed } = loadInstanceConfig().tools;
    expect(allowed).toContain('operator:mcp__web__*');
    expect(matchesAllowedToolId('mcp__web__x', allowed, false)).toBe(true);
    expect(matchesAllowedToolId('mcp__web__x', allowed, true)).toBe(false);
  });

  it('offers an MCP id or namespace keyed in tools.permissions without a configured server', () => {
    writeConfig(`{
      "tools": { "permissions": {
        "mcp__unconfigured__x": { "allow": true },
        "mcp__future__*": { "allow": true }
      } }
    }`);
    const { allowed } = loadInstanceConfig().tools;
    expect(allowed).toContain('mcp__unconfigured__x');
    expect(allowed).toContain('mcp__future__*');
    expect(matchesAllowedToolId('mcp__future__x', allowed, true)).toBe(true);
  });

  it('offers a Workspace candidate only through an explicit tools.permissions key', () => {
    writeConfig(`{
      "mcpServers": {
        "web": { "type": "http", "url": "https://offline.test/mcp" }
      },
      "tools": { "permissions": { "mcp__web__*": { "allow": true } } }
    }`);
    expect(
      matchesAllowedToolId(
        'mcp__web__x',
        loadInstanceConfig().tools.allowed,
        true,
      ),
    ).toBe(true);
  });

  it('hides a fully denied MCP id under an offered namespace with one exclusion rule', () => {
    writeConfig(`{
      "mcpServers": {
        "web": { "type": "http", "url": "https://offline.test/mcp" }
      },
      "tools": { "permissions": { "mcp__web__danger": false } }
    }`);
    const { allowed } = loadInstanceConfig().tools;
    expect(allowed).toContain('operator:mcp__web__*');
    expect(allowed).toContain('!mcp__web__danger');
    expect(matchesAllowedToolId('mcp__web__danger', allowed, false)).toBe(
      false,
    );
    expect(matchesAllowedToolId('mcp__web__other', allowed, false)).toBe(true);
  });

  it('hides a whole namespace that is fully denied', () => {
    writeConfig(`{
      "mcpServers": {
        "web": { "type": "http", "url": "https://offline.test/mcp" }
      },
      "tools": { "permissions": { "mcp__web__*": { "reject": true } } }
    }`);
    expect(
      matchesAllowedToolId(
        'mcp__web__any',
        loadInstanceConfig().tools.allowed,
        false,
      ),
    ).toBe(false);
  });

  it.each([
    'mcp__web*',
    'mcp__web__search*',
    'mcp__web__*__search',
    'mcp__web__**',
    'mcp__*__*',
    'mcp__bad.server__*',
  ])('rejects a malformed MCP namespace wildcard permission key %s', (id) => {
    writeConfig(`{
      "tools": { "permissions": { ${JSON.stringify(id)}: { "allow": true } } }
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/tools\.permissions/);
    expect(() => loadInstanceConfig()).toThrow(id);
  });

  it.each([
    ['malformed', 'mcp__web'],
    ['noncanonical', 'mcp__web__Find Docs'],
    ['overlength', `mcp__web__${'a'.repeat(55)}`],
  ])('rejects a %s MCP permission key', (_case, id) => {
    writeConfig(`{
      "tools": { "permissions": { ${JSON.stringify(id)}: { "allow": true } } }
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/tools\.permissions/);
    expect(() => loadInstanceConfig()).toThrow(id);
  });
});

describe('loadInstanceConfig — precedence (file > built-in default, no bare env fallback)', () => {
  it('a bare legacy env var has NO effect — env reaches config only via {env:...} tokens', () => {
    process.env.DEFAULT_MODEL_ID = 'from-env';
    process.env.RUN_TIMEOUT_SECONDS = '999';
    process.env.TRUST_PROXY = '1';
    writeConfig('{ "runs": { "heartbeatSeconds": 20 } }');
    const config = loadInstanceConfig();
    expect(config.defaults.selector).toBeNull();
    expect(config.runs.timeoutSeconds).toBe(
      BUILT_IN_DEFAULTS.runs.timeoutSeconds,
    );
    expect(config.http.trustProxy).toBeNull();
    // The file value it DID set still applies.
    expect(config.runs.heartbeatSeconds).toBe(20);
  });

  it('the same env var DOES apply when the file references it via a token', () => {
    process.env.DEFAULT_MODEL_ID = 'from-env-via-token';
    writeConfig(
      `{ "defaults": { "selector": "{env:DEFAULT_MODEL_ID}" }, ${modelFixtureJson('from-env-via-token')} }`,
    );
    expect(loadInstanceConfig().defaults.selector).toBe('from-env-via-token');
  });

  it('an explicit null on a nullable setting is unset, same as absent', () => {
    writeConfig('{ "http": { "trustProxy": null } }');
    expect(loadInstanceConfig().http.trustProxy).toBeNull();
  });

  it('falls to the built-in default when the file does not set the key', () => {
    expect(loadInstanceConfig().runs.timeoutSeconds).toBe(
      BUILT_IN_DEFAULTS.runs.timeoutSeconds,
    );
  });
});

describe('loadInstanceConfig — worker profiles (durable-run-workers D2, task 3.1)', () => {
  it('falls to the built-in `all`/`web` profiles when the file does not set `workers`', () => {
    expect(loadInstanceConfig().workers).toEqual(BUILT_IN_DEFAULTS.workers);
  });

  it('merges a file profile over a built-in PER GROUP — tuning one group keeps the others (no silent drop)', () => {
    writeConfig(`{ "workers": { "all": { "runs": 4 } } }`);
    const config = loadInstanceConfig();
    // `all` keeps search-reindex/sessions-cleanup/search-embed at their
    // built-in 1; only runs is overridden — the footgun fix (a wholesale
    // replace would have silently disabled the other groups instance-wide).
    expect(config.workers.all).toEqual({
      runs: 4,
      'search-reindex': 1,
      'sessions-cleanup': 1,
      'search-embed': 1,
    });
    expect(config.workers.web).toEqual({});
  });

  it('a brand-new profile name is added alongside the built-ins, not instead of them', () => {
    writeConfig(`{ "workers": { "heavy": { "runs": 2 } } }`);
    const config = loadInstanceConfig();
    expect(config.workers.heavy).toEqual({ runs: 2 });
    expect(config.workers.all).toEqual(BUILT_IN_DEFAULTS.workers.all);
    expect(config.workers.web).toEqual(BUILT_IN_DEFAULTS.workers.web);
  });

  it('fails boot on an unknown group name, naming the offending path (fail-closed)', () => {
    writeConfig(`{ "workers": { "all": { "embeddings": 1 } } }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/embeddings/);
  });

  it('fails boot on a non-positive concurrency', () => {
    writeConfig(`{ "workers": { "all": { "runs": 0 } } }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
  });
});

describe('loadInstanceConfig — providers[] / models[] (providers-and-models-as-code, #167)', () => {
  it('resolves a valid provider + model pair', () => {
    writeConfig(`{
      "providers": [{ "id": "openai", "type": "openai-responses", "key": "{env:PM_KEY:-}", "baseUrl": "{env:PM_BASE_URL:-}" }],
      "models": [{ "id": "system:openai:gpt-5.4-mini", "provider": "openai", "providerModelId": "gpt-5.4-mini", "contextWindowTokens": 400000 }],
      "defaults": { "selector": "system:openai:gpt-5.4-mini" }
    }`);
    const config = loadInstanceConfig();
    expect(config.providers).toEqual([
      {
        id: 'openai',
        type: 'openai-responses',
        key: null,
        credential: null,
        baseUrl: null,
        headers: { 'X-Session-Id': [{ session: true }] },
      },
    ]);
    expect(config.models).toHaveLength(1);
    expect(config.models[0]).toMatchObject({
      id: 'system:openai:gpt-5.4-mini',
      source: 'system',
      provider: 'openai',
      providerModelId: 'gpt-5.4-mini',
      contextWindowTokens: 400_000,
    });
  });

  it('loads an openai-responses provider with no baseUrl as null', () => {
    writeConfig(
      '{ "providers": [{ "id": "hosted", "type": "openai-responses", "key": "sk-responses" }] }',
    );
    expect(loadInstanceConfig().providers).toEqual([
      {
        id: 'hosted',
        type: 'openai-responses',
        key: 'sk-responses',
        credential: null,
        baseUrl: null,
        headers: { 'X-Session-Id': [{ session: true }] },
      },
    ]);
  });

  it('loads a keyless openai-completions provider against its base URL', () => {
    writeConfig(`{
      "providers": [{
        "id": "local",
        "type": "openai-completions",
        "baseUrl": "http://localhost:11434/v1",
        "key": "{env:PM_KEY_UNSET:-}"
      }]
    }`);
    expect(loadInstanceConfig().providers).toEqual([
      {
        id: 'local',
        type: 'openai-completions',
        key: null,
        credential: null,
        baseUrl: 'http://localhost:11434/v1',
        headers: { 'X-Session-Id': [{ session: true }] },
      },
    ]);
  });

  it('loads a completions provider without contacting its endpoint', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      writeConfig(`{
        "providers": [{ "id": "local", "type": "openai-completions", "baseUrl": "https://endpoint.invalid/v1" }]
      }`);
      expect(loadInstanceConfig().providers).toEqual([
        {
          id: 'local',
          type: 'openai-completions',
          key: null,
          credential: null,
          baseUrl: 'https://endpoint.invalid/v1',
          headers: { 'X-Session-Id': [{ session: true }] },
        },
      ]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('two providers of the same type coexist by distinct id', () => {
    writeConfig(`{
      "providers": [
        { "id": "openai", "type": "openai-completions", "baseUrl": "https://api.openai.test/v1" },
        { "id": "ollama", "type": "openai-completions", "baseUrl": "http://localhost:11434/v1" }
      ]
    }`);
    const config = loadInstanceConfig();
    expect(config.providers.map((p) => p.id)).toEqual(['openai', 'ollama']);
    expect(config.providers).toEqual([
      {
        id: 'openai',
        type: 'openai-completions',
        key: null,
        credential: null,
        baseUrl: 'https://api.openai.test/v1',
        headers: { 'X-Session-Id': [{ session: true }] },
      },
      {
        id: 'ollama',
        type: 'openai-completions',
        key: null,
        credential: null,
        baseUrl: 'http://localhost:11434/v1',
        headers: { 'X-Session-Id': [{ session: true }] },
      },
    ]);
  });

  it.each([
    'A referenced Credential with no login starts',
    'Codex credentials resolve at startup',
  ])('%s', () => {
    writeConfig(`{
      "providers": [{
        "id": "personal-codex",
        "type": "openai-codex",
        "credential": "codex"
      }]
    }`);

    const config = loadInstanceConfig();

    expect(config.providers).toEqual([
      {
        id: 'personal-codex',
        type: 'openai-codex',
        credential: 'codex',
        headers: {},
      },
    ]);
    expect(config.credentialReferences).toEqual(
      new Map([['codex', 'openai-codex']]),
    );
  });
  it.each([
    [{ id: 'personal-codex', type: 'openai-codex' }, 'credential'],
    [
      {
        id: 'personal-codex',
        type: 'openai-codex',
        credential: '   ',
      },
      'credential',
    ],
    [
      {
        id: 'personal-codex',
        type: 'openai-codex',
        credential: 'codex',
        key: 'inline-secret',
      },
      'key',
    ],
    [
      {
        id: 'personal-codex',
        type: 'openai-codex',
        credential: 'codex',
        accountId: 'account-id',
      },
      'accountId',
    ],
    [
      {
        id: 'personal-codex',
        type: 'openai-codex',
        credential: 'codex',
        baseUrl: 'https://untrusted.example.test',
      },
      'baseUrl',
    ],
  ] as const)('Missing or invalid Codex configuration', (provider, field) => {
    writeConfig(JSON.stringify({ providers: [provider] }));

    try {
      loadInstanceConfig();
      expect.unreachable('expected Codex configuration to fail');
    } catch (error) {
      const message = errorMessage(error);

      const fieldPath =
        field === 'accountId' || field === 'baseUrl'
          ? `/providers[personal-codex]/${field}`
          : field === 'credential' && !('credential' in provider)
            ? "/providers[personal-codex]: must have required property 'credential'"
            : `providers[personal-codex].${field}`;

      expect(message).toContain(fieldPath);
      expect(message).not.toContain('inline-secret');
      expect(message).not.toContain('account-id');
    }
  });
  it('A header and a Codex provider share a name', () => {
    writeConfig(`{
      "providers": [
        {
          "id": "codex",
          "type": "openai-codex",
          "credential": "shared"
        },
        {
          "id": "gateway",
          "type": "openai-responses",
          "headers": { "Authorization": "{credential:shared}" }
        }
      ]
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      'providers[codex].credential and providers[gateway].headers',
    );
  });

  it('does not read a Codex auth document or include its tokens', () => {
    const credentialFile = path.join(tmpDir, 'codex-auth.json');
    const secret = 'codex-secret-canary';
    writeFileSync(
      credentialFile,
      `{ "tokens": { "access_token": "${secret}" } }`,
    );
    writeConfig(`{
      "providers": [{
        "id": "personal-codex",
        "type": "openai-codex",
        "credential": "codex"
      }]
    }`);

    const config = loadInstanceConfig();

    expect(configuredCredentials(config)).not.toContain(secret);
    expect(config.providers[0]).not.toHaveProperty('key');
    expect(config.providers[0]).not.toHaveProperty('accountId');
  });

  it('accepts headers on a Codex provider without adding a default', () => {
    writeConfig(`{
      "providers": [{
        "id": "personal-codex",
        "type": "openai-codex",
        "credential": "codex",
        "headers": { "X-Session-Id": "{session:id}", "x-custom": "value" }
      }]
    }`);

    expect(loadInstanceConfig().providers).toEqual([
      {
        id: 'personal-codex',
        type: 'openai-codex',
        credential: 'codex',
        headers: {
          'X-Session-Id': [{ session: true }],
          'x-custom': [{ literal: 'value' }],
        },
      },
    ]);
  });

  it('rejects the forbidden Codex baseUrl configuration field', () => {
    writeConfig(`{
      "providers": [{
        "id": "personal-codex",
        "type": "openai-codex",
        "credential": "codex",
        "baseUrl": "https://untrusted.example.test"
      }]
    }`);

    expect(() => loadInstanceConfig()).toThrow(/baseUrl/u);
  });

  it('rejects a duplicate provider id', () => {
    writeConfig(`{
      "providers": [
        { "id": "openai", "type": "openai-responses" },
        { "id": "openai", "type": "openai-responses" }
      ]
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(
      /duplicate provider id "openai"/,
    );
  });

  it('fails boot naming the field when openai-completions omits baseUrl', () => {
    writeConfig(
      `{ "providers": [{ "id": "local", "type": "openai-completions" }] }`,
    );

    try {
      loadInstanceConfig();
      expect.unreachable('expected a missing completions baseUrl to fail');
    } catch (error) {
      expect(errorMessage(error)).toContain('/providers[local]');
      expect(errorMessage(error)).toContain(
        "must have required property 'baseUrl'",
      );
    }
  });

  it('fails boot naming the field when an openai-completions baseUrl interpolates to empty', () => {
    writeConfig(`{
      "providers": [{
        "id": "local",
        "type": "openai-completions",
        "baseUrl": "{env:IC_EMPTY_BASE_URL}"
      }]
    }`);

    try {
      loadInstanceConfig({ IC_EMPTY_BASE_URL: '   ' });
      expect.unreachable('expected a blank completions baseUrl to fail');
    } catch (error) {
      expect(errorMessage(error)).toBe(
        'providers[local].baseUrl: must resolve to a nonblank string',
      );
    }
  });

  it.each(['openai-responses', 'openai-completions'] as const)(
    'rejects the Codex-only accountId on an %s provider',
    (type) => {
      writeConfig(`{
        "providers": [{
          "id": "p",
          "type": "${type}",
          "baseUrl": "https://example.test/v1",
          "accountId": "account-id"
        }]
      }`);

      try {
        loadInstanceConfig();
        expect.unreachable('expected a Codex-only accountId to fail');
      } catch (error) {
        expect(errorMessage(error)).toContain('/providers[p]');
      }
    },
  );

  it('rejects a Codex provider as an embedding backend', () => {
    writeConfig(`{
      "providers": [{
        "id": "personal-codex",
        "type": "openai-codex",
        "credential": "codex"
      }],
      "embeddingModels": [{
        "id": "codex-embedding",
        "provider": "personal-codex",
        "providerModelId": "text-embedding-3-small",
        "dimensions": 1536
      }]
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      /embeddingModels\[codex-embedding\]\.wire/,
    );
  });

  it('rejects a duplicate model id', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "models": [
        { "id": "m", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000 },
        { "id": "m", "provider": "p", "providerModelId": "y", "contextWindowTokens": 1000 }
      ]
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/duplicate model id "m"/);
  });

  it('fails boot naming the model id and the dangling reference when models[].provider is unknown', () => {
    writeConfig(`{
      "models": [{ "id": "m", "provider": "ghost", "providerModelId": "x", "contextWindowTokens": 1000 }]
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/models\[m\]\.provider/);
    expect(() => loadInstanceConfig()).toThrow(/"ghost"/);
  });

  it('fails schema validation when a model omits contextWindowTokens', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "models": [{ "id": "m", "provider": "p", "providerModelId": "x" }]
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
  });

  it('fails schema validation when contextWindowTokens is non-positive', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "models": [{ "id": "m", "provider": "p", "providerModelId": "x", "contextWindowTokens": 0 }]
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
  });

  describe('models[].systemPromptFile', () => {
    it('resolves a relative override against the active config directory', () => {
      writePrompt('Relative prompt for {{model.id}}\n', 'prompts/model.md');
      writeConfig(`{
        ${SINGLE_PROVIDER_JSON},
        "models": [{
          "id": "m",
          "provider": "p",
          "providerModelId": "x",
          "contextWindowTokens": 1000,
          "systemPromptFile": "prompts/model.md"
        }]
      }`);

      const model = loadInstanceConfig().models[0];
      expect(model).toMatchObject({ systemPromptSource: 'model_override' });
      expect(
        renderSystemPromptTemplate({
          template: model.systemPromptTemplate,
          model,
          anchor: TEST_ANCHOR,
        }).text,
      ).toBe('Relative prompt for m');
    });

    it('reads an absolute override path unchanged', () => {
      const promptPath = writePrompt('Absolute prompt', 'absolute.md');
      writeConfig(`{
        ${SINGLE_PROVIDER_JSON},
        "models": [{
          "id": "m",
          "provider": "p",
          "providerModelId": "x",
          "contextWindowTokens": 1000,
          "systemPromptFile": ${JSON.stringify(promptPath)}
        }]
      }`);

      const model = loadInstanceConfig().models[0];
      expect(model).toMatchObject({ systemPromptSource: 'model_override' });
      expect(
        renderSystemPromptTemplate({
          template: model.systemPromptTemplate,
          model,
          anchor: TEST_ANCHOR,
        }).text,
      ).toBe('Absolute prompt');
    });

    it('normalizes CRLF and CR to LF while removing whitespace only at EOF', () => {
      writePrompt('alpha  \r\nbeta\t\rthird\r\n \t\r\n', 'prompt.md');
      writeConfig(`{
        ${SINGLE_PROVIDER_JSON},
        "models": [{
          "id": "m",
          "provider": "p",
          "providerModelId": "x",
          "contextWindowTokens": 1000,
          "systemPromptFile": "prompt.md"
        }]
      }`);

      expect(renderFirstModel()).toBe('alpha  \nbeta\t\nthird');
    });

    it('renders the exact id, name, and literal-name escape surface in an override', () => {
      writePrompt(
        String.raw`id {{model.id}} name {{model.name}} literal \{{model.name}}`,
        'override.md',
      );
      writeConfig(`{
        ${SINGLE_PROVIDER_JSON},
        "models": [{
          "id": "model-id",
          "name": "Model Name",
          "provider": "p",
          "providerModelId": "x",
          "contextWindowTokens": 1000,
          "systemPromptFile": "override.md"
        }]
      }`);

      expect(renderFirstModel()).toBe(
        'id model-id name Model Name literal {{model.name}}',
      );
    });

    it('never carries a declared host path into the resolved catalog entry', () => {
      writePrompt('You are the override.', 'searched.md');
      writeConfig(`{
        ${SINGLE_PROVIDER_JSON},
        "models": [{
          "id": "model-with-override",
          "provider": "p",
          "providerModelId": "x",
          "contextWindowTokens": 1000,
          "systemPromptFile": "searched.md",
          "toolPromptFiles": { "bash": "prompts/bash.md" }
        }]
      }`);

      const model = loadInstanceConfig().models[0];
      // The host path is server-only: it must not survive resolution, since
      // the resolved entry feeds the public model catalog.
      expect(model).not.toHaveProperty('systemPromptFile');
      // The override still took effect, proven by its rendered text.
      expect(
        renderSystemPromptTemplate({
          template: model.systemPromptTemplate,
          model,
          anchor: TEST_ANCHOR,
        }).text,
      ).toContain('You are the override.');
      // The worker-owned file map is internal, not client-facing.
      expect(model.toolPromptFiles).toEqual({ bash: 'prompts/bash.md' });
    });

    it('omits toolPromptFiles entirely when the model declares no overrides', () => {
      writeConfig(`{
        ${SINGLE_PROVIDER_JSON},
        "models": [{
          "id": "model-without-overrides",
          "provider": "p",
          "providerModelId": "x",
          "contextWindowTokens": 1000
        }]
      }`);

      expect(loadInstanceConfig().models[0]).not.toHaveProperty(
        'toolPromptFiles',
      );
    });

    it('uses the packaged project default when the override is omitted', () => {
      writeConfig(`{
        ${SINGLE_PROVIDER_JSON},
        "models": [{
          "id": "model-with-default",
          "provider": "p",
          "providerModelId": "x",
          "contextWindowTokens": 1000
        }]
      }`);

      const model = loadInstanceConfig().models[0];
      expect(model.systemPromptSource).toBe('project_default');
      expect(
        renderSystemPromptTemplate({
          template: model.systemPromptTemplate,
          model,
          anchor: TEST_ANCHOR,
        }).text,
      ).toMatch(/\S/);
      expect(model).not.toHaveProperty('systemPromptFile');
    });

    it('threads the configured model name into the boot-time empty-render probe', () => {
      writePrompt(
        '{{#if model.name}}Hello, {{model.name}}.{{/if}}',
        'named.md',
      );
      writeConfig(`{
        ${SINGLE_PROVIDER_JSON},
        "models": [{
          "id": "model-id",
          "name": "Assistant",
          "provider": "p",
          "providerModelId": "x",
          "contextWindowTokens": 1000,
          "systemPromptFile": "named.md"
        }]
      }`);

      // The template has no unconditional content: if the configured name
      // were not threaded into the boot probe, the probe would render this
      // model as nameless and reject the template as empty at boot — even
      // though the model does have a name and would render fine in use.
      expect(() => loadInstanceConfig()).not.toThrow();
      expect(renderFirstModel()).toBe('Hello, Assistant.');
    });

    it.each([
      ['missing', 'missing.md'],
      ['non-file', 'prompt-directory'],
      ['empty', 'empty.md'],
    ])(
      'fails boot for a %s override without using the default',
      (_kind, file) => {
        if (file === 'prompt-directory') {
          mkdirSync(path.join(tmpDir, file));
        } else if (file === 'empty.md') {
          writePrompt(' \r\n\t', file);
        }

        writeConfig(`{
        ${SINGLE_PROVIDER_JSON},
        "models": [{
          "id": "broken-model",
          "provider": "p",
          "providerModelId": "server-only-model-id",
          "contextWindowTokens": 1000,
          "systemPromptFile": ${JSON.stringify(file)}
        }]
      }`);

        expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
        expect(() => loadInstanceConfig()).toThrow(
          /models\[broken-model\]\.systemPromptFile/,
        );
        expect(() => loadInstanceConfig()).not.toThrow(/server-only-model-id/);
      },
    );
  });

  it('resolves an optional per-model compactionThresholdTokens', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "models": [{ "id": "m", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000, "compactionThresholdTokens": 300 }]
    }`);
    expect(loadInstanceConfig().models[0].compactionThresholdTokens).toBe(300);
  });

  it('fails boot naming the dangling reference when defaults.selector does not match any configured model or model role', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "models": [{ "id": "m", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000 }],
      "defaults": { "selector": "not-configured" }
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(/defaults\.selector/);
  });

  it('fails boot naming the dangling reference when titleGenerationSelector does not match any configured model or model role', () => {
    writeConfig(`{
      "defaults": { "titleGenerationSelector": "not-configured" }
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(
      /defaults\.titleGenerationSelector/,
    );
  });

  it('unset default pointers are always valid (no reference check on null)', () => {
    expect(() => loadInstanceConfig()).not.toThrow();
  });

  it('a resolved provider key never appears in a duplicate-id or dangling-reference error', () => {
    writeConfig(`{
      "providers": [
        { "id": "openai", "type": "openai-responses", "key": "sk-should-never-leak" },
        { "id": "openai", "type": "openai-responses", "key": "sk-should-never-leak" }
      ]
    }`);

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).not.toContain('sk-should-never-leak');
    }
  });

  it('a dangling defaults.selector error never contains the resolved (secret-sourced) value', () => {
    const secretFile = path.join(tmpDir, 'model-id.secret');
    writeFileSync(secretFile, 'sk-should-never-appear-either');
    writeConfig(
      `{ "defaults": { "selector": "{path:${secretFile.replaceAll('\\', String.raw`\\`)}}" } }`,
    );

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).not.toContain(
        'sk-should-never-appear-either',
      );
    }
  });
});

describe('loadInstanceConfig — billing mode (run-usage-accounting M9)', () => {
  it.each([
    ['openai-responses', '"id": "p", "type": "openai-responses"', 'usage'],
    [
      'openai-completions',
      '"id": "p", "type": "openai-completions", "baseUrl": "https://provider.invalid/v1"',
      'usage',
    ],
    ['anthropic-messages', '"id": "p", "type": "anthropic-messages"', 'usage'],
    [
      'openai-codex',
      '"id": "p", "type": "openai-codex", "credential": "codex"',
      'subscription',
    ],
    [
      'opencode-go',
      '"id": "p", "type": "opencode-go", "key": "go-key"',
      'subscription',
    ],
  ] as const)(
    'loads declared provider and model modes for the %s provider',
    (_type, provider, typeDefault) => {
      writeConfig(`{
        "providers": [{ ${provider}, "billing": "subscription" }],
        "models": [{
          "id": "m",
          "provider": "p",
          "providerModelId": "glm-5.3-flash",
          "contextWindowTokens": 1000,
          "billing": "usage"
        }]
      }`);

      const config = loadInstanceConfig();
      expect(config.providers[0]).toMatchObject({ billing: 'subscription' });
      expect(config.models[0]).toMatchObject({ billing: 'usage' });

      writeConfig(`{
        "providers": [{ ${provider} }],
        "models": [{
          "id": "m",
          "provider": "p",
          "providerModelId": "glm-5.3-flash",
          "contextWindowTokens": 1000
        }]
      }`);
      const defaults = loadInstanceConfig();
      expect(defaults.providers[0]).not.toHaveProperty('billing');
      expect(defaults.models[0]).toMatchObject({
        billing: typeDefault,
      });
    },
  );

  it('lets a provider override its provider-type default', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-completions",
        "baseUrl": "https://provider.invalid/v1",
        "billing": "subscription"
      }],
      "models": [{
        "id": "m",
        "provider": "p",
        "providerModelId": "x",
        "contextWindowTokens": 1000
      }]
    }`);

    expect(loadInstanceConfig().models[0]).toMatchObject({
      billing: 'subscription',
    });
  });

  it('keeps omitted provider billing absent while resolving the model default', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "models": [{
        "id": "m",
        "provider": "p",
        "providerModelId": "x",
        "contextWindowTokens": 1000
      }]
    }`);

    const config = loadInstanceConfig();
    expect(config.providers[0]).not.toHaveProperty('billing');
    expect(config.models[0]).toMatchObject({ billing: 'usage' });
  });

  it.each([
    ['provider', 'unknown string', '"metered"', '/providers[p]/billing'],
    ['provider', 'non-string', 'true', '/providers[p]/billing'],
    [
      'provider',
      'env interpolation token',
      '"{env:BILLING}"',
      '/providers[p]/billing',
    ],
    ['model', 'unknown string', '"metered"', '/models[m]/billing'],
    ['model', 'non-string', 'true', '/models[m]/billing'],
    [
      'model',
      'env interpolation token',
      '"{env:BILLING}"',
      '/models[m]/billing',
    ],
  ] as const)(
    'rejects a %s %s and names its entry and field',
    (entryType, _kind, value, path) => {
      const providerBilling =
        entryType === 'provider' ? `"billing": ${value},` : '';

      const modelBilling = entryType === 'model' ? `"billing": ${value},` : '';
      writeConfig(`{
        "providers": [{
          "id": "p",
          "type": "openai-responses",
          ${providerBilling}
        }],
        "models": [{
          "id": "m",
          "provider": "p",
          "providerModelId": "x",
          "contextWindowTokens": 1000,
          ${modelBilling}
        }]
      }`);

      try {
        loadInstanceConfig({ BILLING: 'usage' });
        expect.unreachable('expected an invalid billing declaration to fail');
      } catch (error) {
        expect(errorMessage(error)).toContain(path);
      }
    },
  );

  it('accepts "free" on a provider, resolving it onto its models', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "billing": "free"
      }],
      "models": [{
        "id": "m",
        "provider": "p",
        "providerModelId": "x",
        "contextWindowTokens": 1000
      }]
    }`);

    const config = loadInstanceConfig();
    expect(config.providers[0]).toMatchObject({ billing: 'free' });
    expect(config.models[0]).toMatchObject({ billing: 'free' });
  });

  it('accepts "free" on a model and lets it override the provider type default', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-codex",
        "credential": "codex"
      }],
      "models": [{
        "id": "m",
        "provider": "p",
        "providerModelId": "x",
        "contextWindowTokens": 1000,
        "billing": "free"
      }]
    }`);

    const config = loadInstanceConfig();
    expect(config.models[0]).toMatchObject({ billing: 'free' });
  });

  it('boots a free model that declares pricing with billing still free', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "models": [{
        "id": "m",
        "provider": "p",
        "providerModelId": "x",
        "contextWindowTokens": 1000,
        "billing": "free",
        "pricingUsdPer1M": { "input": 1, "output": 2 }
      }]
    }`);

    const model = loadInstanceConfig().models[0];
    expect(model).toMatchObject({ billing: 'free' });
    expect(model.pricingUsdPer1M).toEqual({ input: 1, output: 2 });
  });
});

describe('loadInstanceConfig — modelRoles / defaults selectors (model-roles)', () => {
  /** A model that declares reasoning levels, plus one that does not. */
  const ROLE_MODELS_JSON = `${SINGLE_PROVIDER_JSON}, "models": [
    {
      "id": "reasoning-model",
      "provider": "p",
      "providerModelId": "x",
      "contextWindowTokens": 1000,
      "reasoning": { "effortLevels": ["low", "high"], "defaultEffort": "low" }
    },
    {
      "id": "plain-model",
      "provider": "p",
      "providerModelId": "y",
      "contextWindowTokens": 1000
    }
  ]`;

  it('resolves a role with two candidates in order, keeping per-candidate effort', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "modelRoles": {
        "coding": {
          "candidates": [
            { "model": "reasoning-model", "effort": "high" },
            { "model": "plain-model" }
          ]
        },
        "fast": { "candidates": [{ "model": "plain-model" }] }
      }
    }`);

    const config = loadInstanceConfig();
    expect(config.modelRoles.map((role) => role.name)).toEqual([
      'coding',
      'fast',
    ]);
    expect(config.modelRoles[0]?.candidates).toEqual([
      { modelId: 'reasoning-model', effort: 'high' },
      { modelId: 'plain-model' },
    ]);
  });

  it('interpolates env tokens in a candidate model and effort before resolving them', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "modelRoles": {
        "coding": {
          "candidates": [
            { "model": "{env:ROLE_MODEL}", "effort": "{env:ROLE_EFFORT}" }
          ]
        }
      }
    }`);

    const config = loadInstanceConfig({
      ...process.env,
      ROLE_MODEL: 'reasoning-model',
      ROLE_EFFORT: 'high',
    });

    expect(config.modelRoles[0]?.candidates).toEqual([
      { modelId: 'reasoning-model', effort: 'high' },
    ]);
  });

  it('fails boot naming the candidate path, not the resolved value, when an interpolated model is unknown', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "modelRoles": {
        "coding": { "candidates": [{ "model": "{env:ROLE_UNKNOWN_MODEL}" }] }
      }
    }`);

    let message: string | undefined;

    try {
      loadInstanceConfig({
        ...process.env,
        ROLE_UNKNOWN_MODEL: 'absent-model',
      });
    } catch (error) {
      message = errorMessage(error);
    }

    expect(message).toBe(
      'modelRoles.coding.candidates[0].model: does not reference any configured model',
    );
    expect(message).not.toContain('absent-model');
  });

  it('does not trim a candidate model reference to match a catalogue id', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "models": [
        { "id": "edge", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000 }
      ],
      "modelRoles": {
        "coding": { "candidates": [{ "model": " edge " }] }
      }
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      'modelRoles.coding.candidates[0].model: does not reference any configured model',
    );
  });

  it('does not trim a candidate effort to match a declared level', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "modelRoles": {
        "coding": {
          "candidates": [{ "model": "reasoning-model", "effort": " high " }]
        }
      }
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      'modelRoles.coding.candidates[0].effort: not a declared effort level of model "reasoning-model"',
    );
  });

  it('fails boot naming a role key that breaks the name grammar', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "modelRoles": { "Coding": { "candidates": [{ "model": "plain-model" }] } }
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      /modelRoles\.Coding: role name must match \^\[a-z\]\[a-z0-9_-\]\{0,31\}\$/,
    );
  });

  it('fails boot naming the candidate when its model is not configured', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "modelRoles": { "coding": { "candidates": [{ "model": "absent-model" }] } }
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      'modelRoles.coding.candidates[0].model: does not reference any configured model',
    );
  });

  it('fails boot naming the candidate effort when the model declares no reasoning', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "modelRoles": {
        "coding": {
          "candidates": [{ "model": "plain-model", "effort": "high" }]
        }
      }
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      'modelRoles.coding.candidates[0].effort: model "plain-model" declares no reasoning',
    );
  });

  it('fails boot naming the candidate effort when the model does not declare that level', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "modelRoles": {
        "coding": {
          "candidates": [{ "model": "reasoning-model", "effort": "medium" }]
        }
      }
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      'modelRoles.coding.candidates[0].effort: not a declared effort level of model "reasoning-model"',
    );
  });

  it('fails boot when one role names the same model twice', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "modelRoles": {
        "coding": {
          "candidates": [
            { "model": "plain-model" },
            { "model": "plain-model" }
          ]
        }
      }
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      'modelRoles.coding.candidates[1].model: model "plain-model" already occurs in @coding',
    );
  });

  it('fails validation when a role declares no candidates', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "modelRoles": { "coding": { "candidates": [] } }
    }`);

    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(
      /\/modelRoles\/coding\/candidates/,
    );
  });

  it('rejects a models[].id that starts with the role sign, naming the entry', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "models": [
        { "id": "@fast", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000 }
      ]
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      'models[@fast].id: must not start with "@" (that sign names a model role)',
    );
  });

  it('boots when defaults.selector names a configured role', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "modelRoles": { "coding": { "candidates": [{ "model": "plain-model" }] } },
      "defaults": { "selector": "@coding" }
    }`);

    expect(loadInstanceConfig().defaults.selector).toBe('@coding');
  });

  it('fails boot when defaults.selector names a role that is not configured', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "defaults": { "selector": "@missing" }
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      'defaults.selector: does not reference any configured model or model role',
    );
  });

  it.each(['modelId', 'titleGenerationModelId'] as const)(
    'fails boot on the retired defaults.%s key as an unrecognized key',
    (key) => {
      writeConfig(`{
        ${ROLE_MODELS_JSON},
        "defaults": { ${JSON.stringify(key)}: "plain-model" }
      }`);

      expect(() => loadInstanceConfig()).toThrow(
        new RegExp(`/defaults/${key}: unrecognized key`, 'u'),
      );
    },
  );
  it('rejects an unknown failover origin with its config path', () => {
    writeConfig('{ "failover": { "schedule": { "availability": "on" } } }');
    expect(() => loadInstanceConfig()).toThrow(/failover.*schedule/u);
  });

  it('rejects a non-positive quota threshold naming its cell', () => {
    writeConfig(
      '{ "failover": { "agent": { "quota": { "switchAfterSeconds": 0 } } } }',
    );
    expect(() => loadInstanceConfig()).toThrow(
      /failover.*agent.*quota.*switchAfterSeconds/u,
    );
  });

  it('allows switchAfterSeconds only on quota cells', () => {
    writeConfig(
      '{ "failover": { "agent": { "availability": { "switchAfterSeconds": 30 } } } }',
    );
    expect(() => loadInstanceConfig()).toThrow(/failover.*availability/u);
  });

  it('resolves global failover cells across origins and groups', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "failover": {
        "owner": { "availability": "on", "access": "off" },
        "agent": { "quota": { "switchAfterSeconds": 42 } }
      }
    }`);

    expect(loadInstanceConfig().failover).toEqual({
      owner: { availability: 'on', access: 'off' },
      agent: { quota: { switchAfterSeconds: 42 } },
    });
  });

  it('names a top-level quota threshold when environment resolution fails', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "failover": {
        "agent": { "quota": { "switchAfterSeconds": "{env:FAILOVER_WAIT}" } }
      }
    }`);

    expect(() =>
      loadInstanceConfig({ ...process.env, FAILOVER_WAIT: 'not-a-number' }),
    ).toThrow(/failover\.agent\.quota\.switchAfterSeconds/u);
  });

  it('resolves a role failover cell and keeps the override partial', () => {
    writeConfig(`{
      ${ROLE_MODELS_JSON},
      "failover": { "agent": { "availability": "on", "quota": "off" } },
      "modelRoles": {
        "coding": {
          "candidates": [{ "model": "plain-model" }],
          "allowPaidFallback": true,
          "failover": { "agent": { "quota": { "switchAfterSeconds": "{env:FAILOVER_WAIT}" } } }
        }
      }
    }`);
    const config = loadInstanceConfig({ ...process.env, FAILOVER_WAIT: '42' });
    expect(config.failover.agent?.availability).toBe('on');
    expect(config.modelRoles[0]).toMatchObject({
      allowPaidFallback: true,
      failover: { agent: { quota: { switchAfterSeconds: 42 } } },
    });
  });
});

describe('loadInstanceConfig — embeddingModels[] / search.* (chat-search-embeddings, task 5.1)', () => {
  it('resolves a valid embedding model and per-corpus selection', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "embeddingModels": [
        { "id": "e", "provider": "p", "providerModelId": "text-embedding-3-small", "dimensions": 1536 }
      ],
      "search": { "chats": { "embeddingModelId": "e" } }
    }`);
    const config = loadInstanceConfig();
    expect(config.embeddingModels).toHaveLength(1);
    expect(config.embeddingModels[0]).toMatchObject({
      id: 'e',
      provider: 'p',
      providerModelId: 'text-embedding-3-small',
      dimensions: 1536,
      batchSize: 32,
      distanceMetric: 'cosine',
    });
    expect(config.search.chats.embeddingModelId).toBe('e');
  });

  it('defaults batchSize and distanceMetric off unedited config, and omits optional fields', () => {
    expect(loadInstanceConfig().embeddingModels).toEqual([]);
    expect(loadInstanceConfig().search).toEqual({
      chats: { embeddingModelId: null },
    });
  });

  it('rejects the removed canonical model excerpt activation key', () => {
    writeConfig(
      '{ "search": { "chats": { "canonicalModelExcerpts": true } } }',
    );

    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
  });

  it('resolves batchSize/distanceMetric/revision/prefixes when set', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "embeddingModels": [
        {
          "id": "e", "provider": "p", "providerModelId": "m", "dimensions": 8,
          "batchSize": 16, "distanceMetric": "cosine", "revision": "v2",
          "documentPrefix": "passage: ", "queryPrefix": "query: "
        }
      ]
    }`);
    expect(loadInstanceConfig().embeddingModels[0]).toMatchObject({
      batchSize: 16,
      distanceMetric: 'cosine',
      revision: 'v2',
      documentPrefix: 'passage: ',
      queryPrefix: 'query: ',
    });
  });

  it('rejects a duplicate embedding model id', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "embeddingModels": [
        { "id": "e", "provider": "p", "providerModelId": "m1", "dimensions": 8 },
        { "id": "e", "provider": "p", "providerModelId": "m2", "dimensions": 8 }
      ]
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(
      /duplicate embedding model id "e"/,
    );
  });

  it('fails boot naming the embedding model id and the dangling reference when embeddingModels[].provider is unknown', () => {
    writeConfig(`{
      "embeddingModels": [
        { "id": "e", "provider": "ghost", "providerModelId": "m", "dimensions": 8 }
      ]
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(
      /embeddingModels\[e\]\.provider/,
    );
    expect(() => loadInstanceConfig()).toThrow(/"ghost"/);
  });

  it('fails schema validation when dimensions is non-positive', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "embeddingModels": [
        { "id": "e", "provider": "p", "providerModelId": "m", "dimensions": 0 }
      ]
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
  });

  it('fails schema validation when batchSize is non-positive', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "embeddingModels": [
        { "id": "e", "provider": "p", "providerModelId": "m", "dimensions": 8, "batchSize": 0 }
      ]
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
  });

  it('fails schema validation on an unsupported distanceMetric', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "embeddingModels": [
        { "id": "e", "provider": "p", "providerModelId": "m", "dimensions": 8, "distanceMetric": "euclidean" }
      ]
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
  });

  it('fails boot naming the dangling reference when search.chats.embeddingModelId does not match any embeddingModels[].id', () => {
    writeConfig(`{
      "search": { "chats": { "embeddingModelId": "not-configured" } }
    }`);
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(
      /search\.chats\.embeddingModelId/,
    );
  });

  it('a self-hosted keyless local provider needs no new configuration concept', () => {
    writeConfig(`{
      "providers": [{ "id": "local", "type": "openai-completions", "baseUrl": "http://localhost:11434/v1" }],
      "embeddingModels": [
        { "id": "e", "provider": "local", "providerModelId": "bge-m3", "dimensions": 1024 }
      ]
    }`);
    const config = loadInstanceConfig();
    expect(config.embeddingModels[0].provider).toBe('local');
    expect(config.providers[0]).toEqual({
      id: 'local',
      type: 'openai-completions',
      key: null,
      credential: null,
      baseUrl: 'http://localhost:11434/v1',
      headers: { 'X-Session-Id': [{ session: true }] },
    });
  });
});

describe('loadInstanceConfig — no secret in logs', () => {
  it('a coercion failure alongside an already-resolved sibling secret never leaks the secret', () => {
    // http.trustProxy resolves before runs.* in loadInstanceConfig's assembly
    // order, so the secret below is already resolved in memory by the time
    // the runs.timeoutSeconds coercion throws. (Not routed through
    // defaults.selector here — providers-and-models-as-code, #167, boot-
    // validates that pointer against models[], which would throw earlier for
    // an unrelated reason and stop exercising this coercion-failure path.)
    process.env.RUN_TIMEOUT_SECONDS_SRC = 'garbage';
    const secretFile = path.join(tmpDir, 'openai.secret');
    writeFileSync(secretFile, 'sk-should-never-appear-in-any-error');
    writeConfig(`{
      "http": { "trustProxy": "{path:${secretFile.replaceAll('\\', String.raw`\\`)}}" },
      "runs": { "timeoutSeconds": "{env:RUN_TIMEOUT_SECONDS_SRC}" }
    }`);

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).not.toContain(
        'sk-should-never-appear-in-any-error',
      );
    }

    delete process.env.RUN_TIMEOUT_SECONDS_SRC;
  });

  it('a resolved embedding-provider credential never appears in a duplicate-id, dangling-reference, or binding error (extends the models[] redaction coverage for embeddingModels[])', () => {
    writeConfig(`{
      "providers": [{ "id": "p", "type": "openai-responses", "key": "sk-embed-should-never-leak" }],
      "embeddingModels": [
        { "id": "e", "provider": "p", "providerModelId": "m1", "dimensions": 8 },
        { "id": "e", "provider": "p", "providerModelId": "m2", "dimensions": 8 }
      ]
    }`);

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).not.toContain('sk-embed-should-never-leak');
    }
  });

  it('a dangling search.chats.embeddingModelId error never contains a resolved (secret-sourced) value', () => {
    const secretFile = path.join(tmpDir, 'embedding-model-id.secret');
    writeFileSync(secretFile, 'sk-embed-should-never-appear-either');
    const escapedPath = secretFile.replaceAll('\\', String.raw`\\`);
    writeConfig(
      `{ "search": { "chats": { "embeddingModelId": "{path:${escapedPath}}" } } }`,
    );

    try {
      loadInstanceConfig();
      expect.unreachable('expected throw');
    } catch (error) {
      expect(errorMessage(error)).not.toContain(
        'sk-embed-should-never-appear-either',
      );
    }
  });
});

describe('loadInstanceConfig — models[].reasoning (add-reasoning-effort)', () => {
  const model = (reasoning: string) =>
    `{
      ${SINGLE_PROVIDER_JSON},
      "models": [{
        "id": "m", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000,
        "reasoning": ${reasoning}
      }]
    }`;

  it('resolves a declared effort vocabulary and defaults the cache flag to false', () => {
    writeConfig(
      model('{ "effortLevels": ["low", "high"], "defaultEffort": "high" }'),
    );
    expect(loadInstanceConfig().models[0]?.reasoning).toEqual({
      effortLevels: [{ value: 'low' }, { value: 'high' }],
      defaultEffort: 'high',
      cacheInvalidatedByEffortChange: false,
    });
  });

  it('carries an explicit cache flag through', () => {
    writeConfig(
      model(
        '{ "effortLevels": ["low"], "defaultEffort": "low", "cacheInvalidatedByEffortChange": true }',
      ),
    );
    expect(
      loadInstanceConfig().models[0]?.reasoning?.cacheInvalidatedByEffortChange,
    ).toBe(true);
  });

  it('omits reasoning entirely for a model that declares none', () => {
    writeConfig(
      `{ ${SINGLE_PROVIDER_JSON}, "models": [{ "id": "m", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000 }] }`,
    );
    expect(loadInstanceConfig().models[0]).not.toHaveProperty('reasoning');
  });

  // Levels are opaque PROVIDER tokens: Stead constrains nothing about their
  // text, because every provider disagrees on the vocabulary and changes it
  // between releases. Casing, separators, and order all survive verbatim.
  it('accepts arbitrary level text and preserves authored order', () => {
    writeConfig(
      model(
        '{ "effortLevels": ["MAX", "very-high", "effort_2", "none"], "defaultEffort": "none" }',
      ),
    );
    expect(loadInstanceConfig().models[0]?.reasoning?.effortLevels).toEqual([
      { value: 'MAX' },
      { value: 'very-high' },
      { value: 'effort_2' },
      { value: 'none' },
    ]);
  });

  it('normalizes a mixed bare-string and labeled array', () => {
    writeConfig(
      model(
        '{ "effortLevels": ["none", { "value": "xhigh", "label": "Extra High" }, "max"], "defaultEffort": "none" }',
      ),
    );
    expect(loadInstanceConfig().models[0]?.reasoning?.effortLevels).toEqual([
      { value: 'none' },
      { value: 'xhigh', label: 'Extra High' },
      { value: 'max' },
    ]);
  });

  it('rejects a labeled object missing label', () => {
    writeConfig(
      model('{ "effortLevels": [{ "value": "low" }], "defaultEffort": "low" }'),
    );
    expect(() => loadInstanceConfig()).toThrow(
      /models\[m\]\/reasoning\/effortLevels\/0/,
    );
  });

  it('rejects a whitespace-only label', () => {
    writeConfig(
      model(
        '{ "effortLevels": [{ "value": "low", "label": "  " }], "defaultEffort": "low" }',
      ),
    );
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(
      /models\[m\]\.reasoning\.effortLevels\[0\]\.label: must not be blank/,
    );
  });

  it('rejects a defaultEffort absent from effortLevels, naming the model', () => {
    writeConfig(
      model('{ "effortLevels": ["low", "high"], "defaultEffort": "medium" }'),
    );
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(
      /models\[m\]\.reasoning\.defaultEffort: "medium" is not one of effortLevels \[low, high\]/,
    );
  });

  // Case-sensitivity is a consequence of "no normalization", not a rule of its
  // own — an operator who writes "High" as the default gets a boot failure
  // rather than a silent fold onto "high".
  it('rejects a defaultEffort differing only by case', () => {
    writeConfig(model('{ "effortLevels": ["high"], "defaultEffort": "High" }'));
    expect(() => loadInstanceConfig()).toThrow(
      /reasoning\.defaultEffort: "High" is not one of/,
    );
  });

  it('rejects a missing defaultEffort rather than implying one', () => {
    writeConfig(model('{ "effortLevels": ["low", "high"] }'));
    expect(() => loadInstanceConfig()).toThrow(
      /models\[m\]\/reasoning: must have required property 'defaultEffort'/,
    );
  });

  it('rejects an empty effortLevels', () => {
    writeConfig(model('{ "effortLevels": [], "defaultEffort": "low" }'));
    expect(() => loadInstanceConfig()).toThrow(
      /models\[m\]\/reasoning\/effortLevels: must NOT have fewer than 1 items/,
    );
  });

  it('rejects a duplicate value', () => {
    writeConfig(
      model('{ "effortLevels": ["low", "low"], "defaultEffort": "low" }'),
    );
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(
      /models\[m\]\.reasoning\.effortLevels\[1\]: duplicate value "low"/,
    );
  });

  it('rejects a duplicate value across bare string and object forms', () => {
    writeConfig(
      model(
        '{ "effortLevels": ["low", { "value": "low", "label": "Low" }], "defaultEffort": "low" }',
      ),
    );
    expect(() => loadInstanceConfig()).toThrow(
      /models\[m\]\.reasoning\.effortLevels\[1\]: duplicate value "low"/,
    );
  });

  it('rejects a blank level', () => {
    writeConfig(
      model('{ "effortLevels": ["low", ""], "defaultEffort": "low" }'),
    );
    expect(() => loadInstanceConfig()).toThrow(
      /models\[m\]\/reasoning\/effortLevels\/1/,
    );
  });

  it('rejects a whitespace-only level, which minLength:1 alone would admit', () => {
    writeConfig(
      model('{ "effortLevels": ["low", "  "], "defaultEffort": "low" }'),
    );
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(
      /models\[m\]\.reasoning\.effortLevels\[1\]: must not be blank/,
    );
  });

  // Guards the blank check against being "fixed" into a trim: padding makes an
  // odd provider token, not an invalid one, and must survive byte-for-byte.
  it('keeps a padded but nonblank level verbatim', () => {
    writeConfig(
      model('{ "effortLevels": [" low "], "defaultEffort": " low " }'),
    );
    expect(loadInstanceConfig().models[0]?.reasoning).toMatchObject({
      effortLevels: [{ value: ' low ' }],
      defaultEffort: ' low ',
    });
  });

  it('rejects the retired boolean form, naming the model', () => {
    writeConfig(model('true'));
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    expect(() => loadInstanceConfig()).toThrow(
      /models\[m\]\/reasoning: must be object/,
    );
  });

  it('rejects an unknown key inside the reasoning object', () => {
    writeConfig(
      model(
        '{ "effortLevels": ["low"], "defaultEffort": "low", "available": true }',
      ),
    );
    expect(() => loadInstanceConfig()).toThrow(
      /models\[m\]\/reasoning\/available: unrecognized key/,
    );
  });

  // The id-bearing path is a general improvement to models[] schema errors,
  // so it must degrade gracefully for the entry whose own `id` is the problem.
  it('falls back to the positional path when the entry has no usable id', () => {
    writeConfig(
      `{ ${SINGLE_PROVIDER_JSON}, "models": [{ "id": "", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000 }] }`,
    );
    expect(() => loadInstanceConfig()).toThrow(
      /\/models\/0\/id: must NOT have fewer than 1 characters/,
    );
  });
});

describe('loadInstanceConfig — models[].input (vision-media, task 2.1)', () => {
  /** Write a one-model config whose `models[]` entry carries `fields`. */
  function writeModel(fields: string): void {
    writeConfig(
      `{ ${SINGLE_PROVIDER_JSON}, "models": [{ "id": "m", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000${fields} }] }`,
    );
  }

  it('resolves an omitted input to text only', () => {
    writeModel('');
    expect(loadInstanceConfig().models[0]?.input).toEqual(['text']);
  });

  it('retains a declared image input in declared order', () => {
    writeModel(', "input": ["text", "image"]');
    expect(loadInstanceConfig().models[0]?.input).toEqual(['text', 'image']);

    writeModel(', "input": ["image", "text"]');
    expect(loadInstanceConfig().models[0]?.input).toEqual(['image', 'text']);
  });

  it('retains a declared pdf input in declared order', () => {
    writeModel(', "input": ["text", "pdf"]');
    expect(loadInstanceConfig().models[0]?.input).toEqual(['text', 'pdf']);
  });

  it.each([
    ['["image"]', 'an input without text'],
    ['[]', 'an empty input'],
    ['["text", "audio"]', 'an unknown modality'],
    ['["text", "text"]', 'a repeated text'],
    ['["text", "image", "image"]', 'a repeated image'],
    ['["text", "pdf", "pdf"]', 'a repeated pdf'],
  ])(
    'fails startup on %s (%s), naming the model id and the input field',
    (input) => {
      writeModel(`, "input": ${input}`);
      expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
      expect(() => loadInstanceConfig()).toThrow(/models\[m\]\/input/);
    },
  );

  it('does not verify a declared image input against the provider', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      writeModel(', "input": ["text", "image"]');
      expect(loadInstanceConfig().models[0]?.input).toEqual(['text', 'image']);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

// The JSONC parser builds every nested record with a null prototype, and
// `providerOptions` is retained verbatim, so it is compared with `toEqual`:
// full content equality without `toStrictEqual`'s extra prototype type check,
// which no parser-produced record can satisfy.
describe('loadInstanceConfig — models[].providerOptions / models[].maxOutputTokens (anthropic-provider, task 2.1)', () => {
  /** Write a one-model config whose `models[]` entry carries `fields`, the providerOptions/maxOutputTokens keys under test. */
  function writeModel(fields: string): void {
    const entry = `{ "id": "m", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000${fields} }`;
    writeConfig(`{ ${SINGLE_PROVIDER_JSON}, "models": [${entry}] }`);
  }

  /** Runs the loader and returns the message it failed with. */
  function failureMessage(): string {
    try {
      loadInstanceConfig();
    } catch (error) {
      return errorMessage(error);
    }

    throw new Error('expected loadInstanceConfig to fail');
  }

  it('retains an unrecognized providerOptions object verbatim, nested containers included', () => {
    const providerOptions = {
      reasoningSummary: 'detailed',
      thinking: {
        type: 'adaptive',
        budget_tokens: 2048,
        nested: { list: [1, 'two', true, null] },
      },
    };

    writeModel(`, "providerOptions": ${JSON.stringify(providerOptions)}`);

    expect(loadInstanceConfig().models[0].providerOptions).toEqual(
      providerOptions,
    );
  });

  it.each([
    ['null', 'null'],
    ['an array', '[{ "reasoningSummary": "auto" }]'],
    ['a string', '"reasoningSummary"'],
    ['a number', '1'],
    ['a boolean', 'true'],
  ])(
    'rejects %s providerOptions, naming the model id and the field',
    (_description, literal) => {
      writeModel(`, "providerOptions": ${literal}`);

      expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
      expect(() => loadInstanceConfig()).toThrow(
        /models\[m\]\/providerOptions: must be object/,
      );
    },
  );

  it.each([
    ['{env:...}', '{env:PROVIDER_OPTIONS_SECRET}'],
    ['{path:...}', '{path:/run/secrets/provider-option}'],
  ])(
    'rejects %s syntax in a string value at any depth without exposing a resolved value',
    (_kind, token) => {
      process.env.PROVIDER_OPTIONS_SECRET = 'resolved-provider-options-secret';
      writeModel(
        `, "providerOptions": { "gateway": { "headers": [{ "x-api-key": ${JSON.stringify(token)} }] } }`,
      );

      const message = failureMessage();
      expect(message).toMatch(
        /models\[m\]\.providerOptions: provider options must not contain/,
      );
      // Rejection happens BEFORE resolution, so no resolved value (and no
      // other provider-options content) can ride along in the diagnostic.
      expect(message).not.toContain('resolved-provider-options-secret');
    },
  );

  it('resolves a literal maxOutputTokens', () => {
    writeModel(', "maxOutputTokens": 4096');

    expect(loadInstanceConfig().models[0].maxOutputTokens).toBe(4096);
  });

  it('resolves a whole-value interpolation token to a positive integer', () => {
    process.env.IC_MODEL_MAX_OUTPUT_TOKENS = '2048';
    writeModel(', "maxOutputTokens": "{env:IC_MODEL_MAX_OUTPUT_TOKENS}"');

    expect(loadInstanceConfig().models[0].maxOutputTokens).toBe(2048);
  });

  it.each([
    ['zero', '0'],
    ['a fraction', '1.5'],
    ['a negative number', '-5'],
  ])(
    'rejects a literal maxOutputTokens of %s before resolution',
    (_kind, literal) => {
      writeModel(`, "maxOutputTokens": ${literal}`);

      expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
      expect(() => loadInstanceConfig()).toThrow(
        /models\[m\]\/maxOutputTokens/,
      );
    },
  );

  it.each([
    ['zero', '0'],
    ['a fraction', '1.5'],
    ['a negative number', '-5'],
  ])(
    'fails boot naming the model id and field when maxOutputTokens resolves to %s',
    (_kind, resolved) => {
      process.env.IC_MODEL_MAX_OUTPUT_TOKENS = resolved;
      writeModel(', "maxOutputTokens": "{env:IC_MODEL_MAX_OUTPUT_TOKENS}"');

      expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
      expect(() => loadInstanceConfig()).toThrow(
        /models\[m\]\.maxOutputTokens: must be a positive integer/,
      );
    },
  );

  it('resolves a literal firstTokenTimeoutSeconds', () => {
    writeModel(', "firstTokenTimeoutSeconds": 900');

    expect(loadInstanceConfig().models[0].firstTokenTimeoutSeconds).toBe(900);
  });

  it('resolves a whole-value interpolation token for firstTokenTimeoutSeconds', () => {
    process.env.IC_MODEL_FIRST_TOKEN_TIMEOUT = '900';
    writeModel(
      ', "firstTokenTimeoutSeconds": "{env:IC_MODEL_FIRST_TOKEN_TIMEOUT}"',
    );

    expect(loadInstanceConfig().models[0].firstTokenTimeoutSeconds).toBe(900);
  });

  it.each([
    ['zero', '0'],
    ['a fraction', '0.5'],
    ['null', 'null'],
  ])(
    'rejects a literal firstTokenTimeoutSeconds of %s and names its config path',
    (_kind, literal) => {
      writeModel(`, "firstTokenTimeoutSeconds": ${literal}`);

      expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
      expect(() => loadInstanceConfig()).toThrow(
        /models\[m\].*firstTokenTimeoutSeconds|models\[0\].*firstTokenTimeoutSeconds/,
      );
    },
  );

  it.each([
    ['zero', '0'],
    ['a fraction', '0.5'],
  ])(
    'fails boot naming the model id and firstTokenTimeoutSeconds when interpolation resolves to %s',
    (_kind, resolved) => {
      process.env.IC_MODEL_FIRST_TOKEN_TIMEOUT = resolved;
      writeModel(
        ', "firstTokenTimeoutSeconds": "{env:IC_MODEL_FIRST_TOKEN_TIMEOUT}"',
      );

      expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
      expect(() => loadInstanceConfig()).toThrow(
        /models\[m\]\.firstTokenTimeoutSeconds: must be a positive integer/,
      );
    },
  );

  it('resolves a whole-value path interpolation for firstTokenTimeoutSeconds', () => {
    const valuePath = writeConfig('1200', 'first-token-timeout.txt');
    writeModel(`, "firstTokenTimeoutSeconds": "{path:${valuePath}}"`);

    expect(loadInstanceConfig().models[0].firstTokenTimeoutSeconds).toBe(1200);
  });

  it('leaves server-only fields absent when the model declares neither', () => {
    writeModel('');

    const entry = loadInstanceConfig().models[0];
    expect(entry).not.toHaveProperty('providerOptions');
    expect(entry).not.toHaveProperty('maxOutputTokens');
    expect(entry).not.toHaveProperty('firstTokenTimeoutSeconds');
  });

  it('keeps server-only fields out of the public model projection while retaining them for execution', () => {
    writeModel(
      ', "maxOutputTokens": 4096, "firstTokenTimeoutSeconds": 900, "providerOptions": { "reasoningSummary": "detailed" }',
    );

    const entry = loadInstanceConfig().models[0];
    expect(entry.maxOutputTokens).toBe(4096);
    expect(entry.firstTokenTimeoutSeconds).toBe(900);
    expect(entry.providerOptions).toEqual({
      reasoningSummary: 'detailed',
    });

    const publicModel = toPublicModel(entry);
    expect(publicModel).not.toHaveProperty('providerOptions');
    expect(publicModel).not.toHaveProperty('maxOutputTokens');
    expect(publicModel).not.toHaveProperty('firstTokenTimeoutSeconds');
    // The projection still carries what the catalog DOES publish.
    expect(publicModel).toMatchObject({
      id: 'm',
      source: 'system',
      contextWindowTokens: 1000,
    });
  });
});

describe('loadInstanceConfig — anthropic-messages providers (anthropic-provider, task 3.1)', () => {
  it('loads a default and a gateway anthropic provider as authored without contacting either endpoint', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      writeConfig(`{
        "providers": [
          { "id": "anthropic", "type": "anthropic-messages", "key": "sk-anthropic" },
          { "id": "gateway", "type": "anthropic-messages", "baseUrl": "https://api.z.ai/api/anthropic", "key": "{env:PM_KEY_UNSET:-}" }
        ]
      }`);
      expect(loadInstanceConfig().providers).toEqual([
        {
          id: 'anthropic',
          type: 'anthropic-messages',
          key: 'sk-anthropic',
          credential: null,
          baseUrl: null,
          headers: { 'X-Session-Id': [{ session: true }] },
        },
        {
          id: 'gateway',
          type: 'anthropic-messages',
          key: null,
          credential: null,
          baseUrl: 'https://api.z.ai/api/anthropic',
          headers: { 'X-Session-Id': [{ session: true }] },
        },
      ]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('loads an anthropic provider whose baseUrl is explicitly null as the default endpoint', () => {
    writeConfig(`{
      "providers": [{
        "id": "anthropic",
        "type": "anthropic-messages",
        "baseUrl": null,
        "key": "sk-anthropic"
      }]
    }`);

    expect(loadInstanceConfig().providers).toEqual([
      {
        id: 'anthropic',
        type: 'anthropic-messages',
        key: 'sk-anthropic',
        credential: null,
        baseUrl: null,
        headers: { 'X-Session-Id': [{ session: true }] },
      },
    ]);
  });

  it('accepts an anthropic provider that omits key entirely as keyless with the default endpoint', () => {
    writeConfig(`{
      "providers": [{ "id": "anthropic", "type": "anthropic-messages" }]
    }`);

    expect(loadInstanceConfig().providers).toEqual([
      {
        id: 'anthropic',
        type: 'anthropic-messages',
        key: null,
        credential: null,
        baseUrl: null,
        headers: { 'X-Session-Id': [{ session: true }] },
      },
    ]);
  });

  it.each([
    ['an empty literal', '""', {}],
    ['a whitespace-only literal', '"   "', {}],
    [
      'an empty env var',
      '"{env:ANTHROPIC_GATEWAY_BASE_URL}"',
      { ANTHROPIC_GATEWAY_BASE_URL: '' },
    ],
    [
      'a whitespace-only env var',
      '"{env:ANTHROPIC_GATEWAY_BASE_URL}"',
      { ANTHROPIC_GATEWAY_BASE_URL: '   ' },
    ],
  ] as const)(
    'fails boot naming the field when an anthropic baseUrl is %s',
    (_kind, baseUrl, env) => {
      writeConfig(`{
        "providers": [{
          "id": "gateway",
          "type": "anthropic-messages",
          "baseUrl": ${baseUrl},
          "key": "sk-gateway-canary"
        }]
      }`);

      try {
        loadInstanceConfig(env);
        expect.unreachable('expected a blank anthropic baseUrl to fail');
      } catch (error) {
        // Exact equality proves the diagnostic carries the config path and
        // nothing else — no resolved value, canary credential, or token source.
        expect(errorMessage(error)).toBe(
          'providers[gateway].baseUrl: must resolve to a nonblank string',
        );
      }
    },
  );

  it('fails boot naming the field when an anthropic baseUrl resolves empty from a file', () => {
    const baseUrlFile = path.join(tmpDir, 'anthropic-base-url.secret');
    writeFileSync(baseUrlFile, '  \n');
    writeConfig(`{
      "providers": [{
        "id": "gateway",
        "type": "anthropic-messages",
        "baseUrl": "{path:${baseUrlFile.replaceAll('\\', String.raw`\\`)}}",
        "key": "sk-gateway-canary"
      }]
    }`);

    try {
      loadInstanceConfig();
      expect.unreachable('expected an empty-file anthropic baseUrl to fail');
    } catch (error) {
      expect(errorMessage(error)).toBe(
        'providers[gateway].baseUrl: must resolve to a nonblank string',
      );
    }
  });

  it('fails boot naming the entry key when an anthropic key interpolation fails', () => {
    writeConfig(`{
      "providers": [{
        "id": "gateway",
        "type": "anthropic-messages",
        "baseUrl": "https://gateway.test/anthropic",
        "key": "{env:IC_ABSENT_VARIABLE}"
      }]
    }`);

    try {
      loadInstanceConfig({});
      expect.unreachable('expected an unresolved anthropic key to fail');
    } catch (error) {
      // Exact equality proves the diagnostic carries the entry-qualified key
      // path and nothing else — no resolved value or token substitution.
      expect(errorMessage(error)).toBe(
        'providers[gateway].key: required environment variable IC_ABSENT_VARIABLE is not set',
      );
    }
  });

  it('rejects the Codex-only accountId on an anthropic-messages provider', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "anthropic-messages",
        "baseUrl": "https://example.test/v1",
        "accountId": "account-id"
      }]
    }`);

    try {
      loadInstanceConfig();
      expect.unreachable('expected a Codex-only accountId to fail');
    } catch (error) {
      expect(errorMessage(error)).toContain('/providers[p]');
    }
  });

  it('rejects an anthropic-messages provider as an embedding backend', () => {
    writeConfig(`{
      "providers": [{
        "id": "anthropic",
        "type": "anthropic-messages",
        "key": "sk-anthropic"
      }],
      "embeddingModels": [{
        "id": "claude-embedding",
        "provider": "anthropic",
        "providerModelId": "voyage-3",
        "dimensions": 1024
      }]
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      /embeddingModels\[claude-embedding\]\.wire/,
    );
  });
});

describe('loadInstanceConfig — opencode-go providers (opencode-go-provider, task 3.1)', () => {
  it('loads a key-only entry as authored, with no endpoint field and no network at boot', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      writeConfig(`{
        "providers": [{
          "id": "opencode-go",
          "type": "opencode-go",
          "key": "{env:OPENCODE_GO_API_KEY}"
        }]
      }`);

      // Exact equality is also the "no endpoint field" proof: a resolved
      // `baseUrl` or `accountId` would have to appear in this object.
      expect(
        loadInstanceConfig({ OPENCODE_GO_API_KEY: 'go-key' }).providers,
      ).toEqual([
        {
          id: 'opencode-go',
          type: 'opencode-go',
          key: 'go-key',
          credential: null,
          headers: { 'X-Session-Id': [{ session: true }] },
        },
      ]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each(['baseUrl', 'accountId'] as const)(
    'rejects the forbidden %s field, naming the offending configuration path',
    (field) => {
      writeConfig(`{
        "providers": [{
          "id": "opencode-go",
          "type": "opencode-go",
          "key": "go-key",
          "${field}": "https://untrusted.example.test"
        }]
      }`);

      try {
        loadInstanceConfig();
        expect.unreachable(`expected a forbidden ${field} to fail`);
      } catch (error) {
        // The destination is fixed in Stead's code, so the entry is rejected
        // rather than loaded with the field ignored.
        expect(errorMessage(error)).toContain(
          `/providers[opencode-go]/${field}`,
        );
      }
    },
  );

  it('A missing credential fails at boot', () => {
    writeConfig(
      '{ "providers": [{ "id": "opencode-go", "type": "opencode-go" }] }',
    );

    try {
      loadInstanceConfig();
      expect.unreachable('expected a missing Go credential to fail');
    } catch (error) {
      expect(errorMessage(error)).toContain('providers[opencode-go].key');
    }
  });

  it('fails boot naming the entry and field when the key resolves empty, exposing no resolved sibling value', () => {
    const secret = 'go-secret-canary';
    writeConfig(`{
      "providers": [
        {
          "id": "openai",
          "type": "openai-responses",
          "key": "{env:OPENCODE_GO_SIBLING_KEY}"
        },
        {
          "id": "opencode-go",
          "type": "opencode-go",
          "key": "{env:OPENCODE_GO_BLANK:-}"
        }
      ]
    }`);

    try {
      // The sibling credential is already resolved in memory when the Go key
      // fails (providers resolve in order), so a leak would be observable here.
      loadInstanceConfig({
        OPENCODE_GO_SIBLING_KEY: secret,
        OPENCODE_GO_BLANK: '',
      });
      expect.unreachable('expected a blank Go key to fail');
    } catch (error) {
      // Exact equality proves the diagnostic carries the entry-qualified field
      // path and nothing else — no resolved value, canary, or token source.
      expect(errorMessage(error)).toBe(
        'providers[opencode-go].key: must resolve to a nonblank string',
      );
      expect(errorMessage(error)).not.toContain(secret);
    }
  });

  it('rejects an opencode-go provider as an embedding backend', () => {
    writeConfig(`{
      "providers": [{
        "id": "opencode-go",
        "type": "opencode-go",
        "key": "go-key"
      }],
      "embeddingModels": [{
        "id": "go-embedding",
        "provider": "opencode-go",
        "providerModelId": "text-embedding-3-small",
        "dimensions": 1536
      }]
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      /embeddingModels\[go-embedding\]\.wire/,
    );
  });

  it('rejects the same binding at the worker backend-construction path', () => {
    writeConfig(`{
      "providers": [{
        "id": "opencode-go",
        "type": "opencode-go",
        "key": "go-key"
      }]
    }`);
    const { providers } = loadInstanceConfig();

    // The worker re-checks the allowlist when it builds the embed backend, so
    // the exclusion does not depend on the loader having run first.
    expect(() =>
      resolveEmbeddingBackendConfig(
        {
          id: 'go-embedding',
          provider: 'opencode-go',
          providerModelId: 'text-embedding-3-small',
          dimensions: 1536,
          batchSize: DEFAULT_EMBEDDING_BATCH_SIZE,
          distanceMetric: 'cosine',
        },
        providers,
      ),
    ).toThrow(/embeddingModels\[go-embedding\]\.wire/);
  });
});

describe('loadInstanceConfig — stead.config.jsonc.example opencode-go entries (opencode-go-provider, task 3.5)', () => {
  const EXAMPLE_PATH = path.resolve(
    __dirname,
    '../../stead.config.jsonc.example',
  );

  /**
   * The example ships the credential-gated Go entries commented out: the type
   * requires a key, so an unconfigured entry cannot boot. This restores exactly
   * the lines the two `opencode-go block` markers delimit, so the assertions
   * below run against the shipped text rather than a hand-copied fixture.
   */
  function withGoBlocksUncommented(example: string): string {
    let inBlock = false;

    return example
      .split('\n')
      .map((line) => {
        if (line.includes('opencode-go block: start')) {
          inBlock = true;

          return line;
        }

        if (line.includes('opencode-go block: end')) {
          inBlock = false;

          return line;
        }

        return inBlock ? line.replace(/^(\s*)\/\/ ?/u, '$1') : line;
      })
      .join('\n');
  }

  it('ships both Go blocks commented out, so the example still boots unconfigured', () => {
    const copy = path.join(tmpDir, 'stead.config.jsonc');
    writeFileSync(copy, readFileSync(EXAMPLE_PATH, 'utf8'));
    process.env.STEAD_CONFIG_PATH = copy;
    const config = loadInstanceConfig();

    expect(config.providers.map((p) => p.type)).not.toContain('opencode-go');
    expect(config.models.map((m) => m.provider)).not.toContain('opencode-go');
  });

  it('loads both shipped Go models against the Go provider once the blocks are uncommented', () => {
    writeConfig(withGoBlocksUncommented(readFileSync(EXAMPLE_PATH, 'utf8')));
    const config = loadInstanceConfig({ OPENCODE_GO_API_KEY: 'go-key' });

    expect(config.providers).toContainEqual({
      id: 'opencode-go',
      type: 'opencode-go',
      key: 'go-key',
      credential: null,
      headers: { 'X-Session-Id': [{ session: true }] },
    });

    const goModels = config.models.filter((m) => m.provider === 'opencode-go');
    expect(goModels.map((m) => m.id)).toEqual([
      'system:opencode-go:glm-5.3-flash',
      'system:opencode-go:deepseek-v4.1-flash',
    ]);
    expect(goModels.map((m) => m.providerModelId)).toEqual([
      'glm-5.3-flash',
      'deepseek-v4.1-flash',
    ]);

    // The subscription bills per usage window, not per token, so the example
    // declares no rate on either model and cost stays unknown.
    for (const model of goModels) {
      expect(model.pricingUsdPer1M).toBeUndefined();
    }

    // Only the model that reasons declares an effort vocabulary.
    expect(goModels[0].reasoning).toBeUndefined();
    expect(goModels[1].reasoning?.defaultEffort).toBe('medium');
  });
});

describe('loadInstanceConfig — provider request headers (provider-request-headers)', () => {
  it.each([
    [
      'openai-responses',
      '"id": "responses", "type": "openai-responses"',
      { 'X-Session-Id': [{ session: true }] },
    ],
    [
      'openai-completions',
      '"id": "completions", "type": "openai-completions", "baseUrl": "https://example.test/v1"',
      { 'X-Session-Id': [{ session: true }] },
    ],
    [
      'anthropic-messages',
      '"id": "anthropic", "type": "anthropic-messages"',
      { 'X-Session-Id': [{ session: true }] },
    ],
    [
      'openai-codex',
      '"id": "codex", "type": "openai-codex", "credential": "codex"',
      {},
    ],
    [
      'opencode-go',
      '"id": "go", "type": "opencode-go", "key": "key"',
      { 'X-Session-Id': [{ session: true }] },
    ],
  ] as const)(
    'resolves the %s default header map when headers is absent',
    (_type, provider, expected) => {
      writeConfig(`{ "providers": [{ ${provider} }] }`);
      expect(loadInstanceConfig().providers[0]?.headers).toEqual(expected);
    },
  );

  it('removes a default header when null uses a different casing', () => {
    writeConfig(`{
      "providers": [{
        "id": "anthropic",
        "type": "anthropic-messages",
        "headers": { "x-session-id": null }
      }]
    }`);

    expect(loadInstanceConfig().providers[0]?.headers).toEqual({});
  });

  it('loads an opencode-go null header without changing its defaults', () => {
    writeConfig(`{
      "providers": [{
        "id": "go",
        "type": "opencode-go",
        "key": "key",
        "headers": { "x-opencode-session": null }
      }]
    }`);

    expect(loadInstanceConfig().providers[0]?.headers).toEqual({
      'X-Session-Id': [{ session: true }],
    });
  });

  it('replaces a default header with the operator value and casing', () => {
    writeConfig(`{
      "providers": [{
        "id": "responses",
        "type": "openai-responses",
        "headers": { "x-session-id": "stead-{session:id}" }
      }]
    }`);

    expect(loadInstanceConfig().providers[0]?.headers).toEqual({
      'x-session-id': [{ literal: 'stead-' }, { session: true }],
    });
  });

  it('rejects case-fold-colliding header names without printing either value', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": {
          "X-Tag": "first-header-secret",
          "x-tag": "second-header-secret"
        }
      }]
    }`);

    try {
      loadInstanceConfig();
      expect.unreachable('expected a header name collision');
    } catch (error) {
      expect(errorMessage(error)).toContain('providers[p].headers.X-Tag');
      expect(errorMessage(error)).toContain('providers[p].headers.x-tag');
      expect(errorMessage(error)).not.toContain('first-header-secret');
      expect(errorMessage(error)).not.toContain('second-header-secret');
    }
  });

  it('rejects unknown header interpolation tokens by configuration path', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": { "X-Test": "{sesion:id}" }
      }]
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      'providers[p].headers.X-Test: unsupported interpolation token',
    );
  });
  it.each(['{session:other}', '{credential:valid!}', '{credential:!valid}'])(
    'rejects malformed provider header token %s',
    (token) => {
      writeConfig(`{
        "providers": [{
          "id": "p",
          "type": "openai-responses",
          "headers": { "X-Test": "${token}" }
        }]
      }`);

      expect(() => loadInstanceConfig()).toThrow(
        'providers[p].headers.X-Test: unsupported interpolation token',
      );
    },
  );

  it('rejects an unknown interpolation token inside escaped braces', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": { "X-Test": "{{sesion:id}}" }
      }]
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      'providers[p].headers.X-Test: unsupported interpolation token',
    );
  });

  it('rejects a non-string provider header value with its schema path', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": { "X-Test": 5 }
      }]
    }`);

    expect(() => loadInstanceConfig()).toThrow('/providers[p]/headers/X-Test');
  });

  it('rejects an invalid header name by configuration path', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": { "bad name": "value" }
      }]
    }`);

    expect(() => loadInstanceConfig()).toThrow(
      'providers[p].headers.bad name: invalid header name',
    );
  });

  it('keeps a __proto__ header as an own property on a null-prototype map', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": { "__proto__": "literal" }
      }]
    }`);

    const headers = loadInstanceConfig().providers[0]?.headers;
    expect(headers).toBeDefined();

    if (headers === undefined) return;
    expect(Object.getPrototypeOf(headers)).toBeNull();
    expect(Object.hasOwn(headers, '__proto__')).toBe(true);
    expect(headers['__proto__']).toEqual([{ literal: 'literal' }]);
  });

  it('does not rescan interpolated output for header placeholders', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": {
          "X-Test": "{env:TAG}",
          "X-Other": "{env:CREDENTIAL_TOKEN}"
        }
      }]
    }`);

    const config = loadInstanceConfig({
      TAG: '{session:id}',
      CREDENTIAL_TOKEN: '{credential:gw}',
    });

    expect(config.providers[0]?.headers).toEqual({
      'X-Session-Id': [{ session: true }],
      'X-Test': [{ literal: '{session:id}' }],
      'X-Other': [{ literal: '{credential:gw}' }],
    });
    expect(config.credentialReferences.size).toBe(0);
  });

  it('keeps an escaped session token as one literal part', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": { "X-Test": "{{session:id}" }
      }]
    }`);

    expect(loadInstanceConfig().providers[0]?.headers).toEqual({
      'X-Session-Id': [{ session: true }],
      'X-Test': [{ literal: '{session:id}' }],
    });
  });

  it('keeps a JSON-valued header literal as one resolved part', () => {
    writeConfig(
      JSON.stringify({
        providers: [
          {
            id: 'p',
            type: 'openai-responses',
            headers: { 'X-Test': '{"_user":"stead"}' },
          },
        ],
      }),
    );

    expect(loadInstanceConfig().providers[0]?.headers).toEqual({
      'X-Session-Id': [{ session: true }],
      'X-Test': [{ literal: '{"_user":"stead"}' }],
    });
  });

  it('resolves environment interpolation at startup and retains the session token', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": { "X-Test": "{env:DEPLOY}:{session:id}" }
      }]
    }`);

    expect(
      loadInstanceConfig({ DEPLOY: 'prod' }).providers[0]?.headers,
    ).toEqual({
      'X-Session-Id': [{ session: true }],
      'X-Test': [{ literal: 'prod:' }, { session: true }],
    });
  });

  it('keeps an empty fallback value in the resolved map for the renderer to omit', () => {
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": { "X-Test": "{env:UNSET_TAG:-}" }
      }]
    }`);

    const headers = loadInstanceConfig({}).providers[0]?.headers;
    expect(headers).toEqual({
      'X-Session-Id': [{ session: true }],
      'X-Test': [{ literal: '' }],
    });
  });

  it('rejects a control character in a resolved header without printing the value', () => {
    const secret = 'header-secret\nwith-newline';
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": { "X-Test": "{env:HEADER_VALUE}" }
      }]
    }`);

    try {
      loadInstanceConfig({ HEADER_VALUE: secret });
      expect.unreachable('expected a control character rejection');
    } catch (error) {
      expect(errorMessage(error)).toContain('providers[p].headers.X-Test');
      expect(errorMessage(error)).not.toContain('header-secret');
      expect(errorMessage(error)).not.toContain('with-newline');
    }
  });

  it('rejects a non-ASCII resolved header value without printing the value', () => {
    const secret = 'prod→eu';
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": { "X-Test": "{env:HEADER_VALUE}" }
      }]
    }`);

    try {
      loadInstanceConfig({ HEADER_VALUE: secret });
      expect.unreachable('expected a non-ASCII header value rejection');
    } catch (error) {
      expect(errorMessage(error)).toContain('providers[p].headers.X-Test');
      expect(errorMessage(error)).not.toContain(secret);
    }
  });

  it('reports a missing header path interpolation by file location, not value', () => {
    const missingPath = path.join(tmpDir, 'missing-header-file');
    const secret = 'header-secret';
    writeConfig(`{
      "providers": [{
        "id": "p",
        "type": "openai-responses",
        "headers": { "X-Test": "{path:${missingPath.replaceAll('\\', String.raw`\\`)}}" }
      }]
    }`);

    try {
      loadInstanceConfig();
      expect.unreachable('expected a missing header path interpolation');
    } catch (error) {
      expect(errorMessage(error)).toContain('providers[p].headers.X-Test');
      expect(errorMessage(error)).toContain(missingPath);
      expect(errorMessage(error)).not.toContain(secret);
    }
  });
});

describe('loadInstanceConfig — models[].pricingUsdPer1M.cacheWrite (anthropic-provider, task 3.7)', () => {
  /** Write a one-model config whose `models[]` entry carries a `pricingUsdPer1M` object. */
  function writePricedModel(pricing: string): void {
    writeConfig(
      `{ ${SINGLE_PROVIDER_JSON}, "models": [{ "id": "m", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000, "pricingUsdPer1M": ${pricing} }] }`,
    );
  }

  it('loads a declared cache-write rate on the resolved entry', () => {
    writePricedModel(
      '{ "input": 3, "cachedInput": 0.3, "cacheWrite": 3.75, "output": 15 }',
    );

    expect(loadInstanceConfig().models[0].pricingUsdPer1M).toEqual({
      input: 3,
      cachedInput: 0.3,
      cacheWrite: 3.75,
      output: 15,
    });
  });

  it('leaves cacheWrite absent when the entry declares no cache-write rate', () => {
    writePricedModel('{ "input": 3, "output": 15 }');

    expect(loadInstanceConfig().models[0].pricingUsdPer1M).toEqual({
      input: 3,
      output: 15,
    });
  });

  it.each([
    ['negative', '-1'],
    ['non-numeric', '"expensive"'],
  ] as const)(
    'fails boot naming the model id and the field for a %s cacheWrite',
    (_kind, cacheWrite) => {
      writePricedModel(
        `{ "input": 3, "output": 15, "cacheWrite": ${cacheWrite} }`,
      );

      try {
        loadInstanceConfig();
        expect.unreachable('expected a bad cacheWrite to fail');
      } catch (error) {
        expect(errorMessage(error)).toContain('models[m]');
        expect(errorMessage(error)).toContain('cacheWrite');
      }
    },
  );
});

describe('loadInstanceConfig — settings name themselves in every failure', () => {
  /** Every numeric setting, its bound, and the leaf that carries it. */
  const numericLeaves = [
    {
      group: 'runs',
      key: 'maxOutputTokens',
      path: 'runs.maxOutputTokens',
      belowBound: '0',
      boundMessage: 'runs.maxOutputTokens: must be a positive integer',
      atBound: '1',
      nullable: true,
    },
    {
      group: 'runs',
      key: 'heartbeatSeconds',
      path: 'runs.heartbeatSeconds',
      belowBound: '9',
      boundMessage: 'runs.heartbeatSeconds: must be an integer >= 10',
      atBound: '10',
      nullable: false,
    },
    {
      group: 'runs',
      key: 'timeoutSeconds',
      path: 'runs.timeoutSeconds',
      belowBound: '0',
      boundMessage: 'runs.timeoutSeconds: must be a positive integer',
      atBound: '1',
      // Opt-in: absent, null, or an empty-resolving token all mean "no
      // budget" (opt-in-run-limits D1).
      nullable: true,
    },
    {
      group: 'db',
      key: 'poolSize',
      path: 'db.poolSize',
      belowBound: '0',
      boundMessage: 'db.poolSize: must be a positive integer',
      atBound: '1',
      nullable: false,
    },
    {
      group: 'tools',
      key: 'maxStepsPerRun',
      path: 'tools.maxStepsPerRun',
      belowBound: '0',
      boundMessage: 'tools.maxStepsPerRun: must be a positive integer',
      atBound: '1',
      // Opt-in: null means no step cap.
      nullable: true,
    },
    {
      group: 'tools',
      key: 'callTimeoutSeconds',
      path: 'tools.callTimeoutSeconds',
      belowBound: '0',
      boundMessage: 'tools.callTimeoutSeconds: must be a positive integer',
      atBound: '1',
      nullable: false,
    },
  ] as const;

  const writeLeaf = (group: string, key: string, literal: string) =>
    writeConfig(`{ "${group}": { "${key}": ${literal} } }`);

  it.each(numericLeaves)(
    'names $path when its interpolated value falls below the bound',
    ({ group, key, path: configPath, belowBound, boundMessage }) => {
      writeLeaf(group, key, '"{env:IC_NUMERIC}"');

      expect(() => loadInstanceConfig({ IC_NUMERIC: belowBound })).toThrow(
        InstanceConfigError,
      );

      try {
        loadInstanceConfig({ IC_NUMERIC: belowBound });
        throw new Error(`expected ${configPath} to fail`);
      } catch (error) {
        expect(errorMessage(error)).toBe(boundMessage);
      }
    },
  );

  it.each(numericLeaves.filter(({ nullable }) => !nullable))(
    'refuses an empty interpolation for $path instead of falling back',
    ({ group, key, path: configPath }) => {
      writeLeaf(group, key, '"{env:IC_NUMERIC}"');

      try {
        loadInstanceConfig({ IC_NUMERIC: '' });
        throw new Error(`expected ${configPath} to fail`);
      } catch (error) {
        expect(errorMessage(error)).toBe(
          `${configPath}: resolved to an empty value, which is not a valid number`,
        );
      }
    },
  );

  it.each(numericLeaves)(
    'accepts $path exactly at its lower bound',
    ({ group, key, atBound }) => {
      writeLeaf(group, key, '"{env:IC_NUMERIC}"');

      expect(() => loadInstanceConfig({ IC_NUMERIC: atBound })).not.toThrow();
    },
  );

  it('takes each numeric leaf from the file rather than the built-in default', () => {
    writeConfig(`{
      "runs": { "maxOutputTokens": 4321, "heartbeatSeconds": 47 },
      "db": { "poolSize": 7 },
      "tools": { "maxStepsPerRun": 9, "callTimeoutSeconds": 11 }
    }`);

    const config = loadInstanceConfig();
    expect(config.runs.maxOutputTokens).toBe(4321);
    expect(config.runs.heartbeatSeconds).toBe(47);
    expect(config.db.poolSize).toBe(7);
    expect(config.tools.maxStepsPerRun).toBe(9);
    expect(config.tools.callTimeoutSeconds).toBe(11);
    expect(config.runs.maxOutputTokens).not.toBe(
      BUILT_IN_DEFAULTS.runs.maxOutputTokens,
    );
    expect(config.db.poolSize).not.toBe(BUILT_IN_DEFAULTS.db.poolSize);
  });

  it('names the dangling pointer and the catalog it failed to reference', () => {
    writeConfig(`{
      "defaults": { "selector": "absent-model" },
      ${modelFixtureJson('present-model')}
    }`);

    try {
      loadInstanceConfig();
      throw new Error('expected a dangling defaults.selector to fail');
    } catch (error) {
      expect(errorMessage(error)).toBe(
        'defaults.selector: does not reference any configured model or model role',
      );
    }

    writeConfig(`{
      "defaults": { "titleGenerationSelector": "absent-model" },
      ${modelFixtureJson('present-model')}
    }`);

    try {
      loadInstanceConfig();
      throw new Error('expected a dangling titleGenerationSelector to fail');
    } catch (error) {
      expect(errorMessage(error)).toBe(
        'defaults.titleGenerationSelector: does not reference any configured model or model role',
      );
    }

    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "embeddingModels": [
        { "id": "e", "provider": "p", "providerModelId": "x", "dimensions": 8 }
      ],
      "search": { "chats": { "embeddingModelId": "absent-embedding" } }
    }`);

    try {
      loadInstanceConfig();
      throw new Error('expected a dangling embeddingModelId to fail');
    } catch (error) {
      expect(errorMessage(error)).toBe(
        'search.chats.embeddingModelId: does not reference any configured embeddingModels[].id',
      );
    }
  });

  it('scopes an interpolation failure to the setting that carries the token', () => {
    writeConfig('{ "defaults": { "selector": "{env:IC_ABSENT_VARIABLE}" } }');

    try {
      loadInstanceConfig({});
      throw new Error('expected an unresolved token to fail');
    } catch (error) {
      expect(errorMessage(error)).toMatch(/^defaults\.selector: /u);
    }

    writeConfig(
      '{ "defaults": { "titleGenerationSelector": "{env:IC_ABSENT_VARIABLE}" } }',
    );

    try {
      loadInstanceConfig({});
      throw new Error('expected an unresolved token to fail');
    } catch (error) {
      expect(errorMessage(error)).toMatch(
        /^defaults\.titleGenerationSelector: /u,
      );
    }
  });
});

describe('loadInstanceConfig — per-entry settings name their own entry', () => {
  it('keeps a configured provider credential and base url instead of unsetting them', () => {
    writeConfig(
      '{ "providers": [{ "id": "p", "type": "openai-completions", "key": "literal-key", "baseUrl": "https://example.test" }] }',
    );

    const provider = loadInstanceConfig().providers[0];

    if (provider?.type !== 'openai-completions') {
      expect.unreachable('expected an openai-completions provider');
    }

    expect(provider.key).toBe('literal-key');
    expect(provider.baseUrl).toBe('https://example.test');
  });

  it('scopes a provider interpolation failure to that provider entry', () => {
    writeConfig(
      '{ "providers": [{ "id": "p", "type": "openai-responses", "key": "{env:IC_ABSENT_VARIABLE}" }] }',
    );

    try {
      loadInstanceConfig({});
      throw new Error('expected an unresolved provider key to fail');
    } catch (error) {
      expect(errorMessage(error)).toMatch(/^providers\[p\]\.key: /u);
    }

    writeConfig(
      '{ "providers": [{ "id": "p", "type": "openai-responses", "baseUrl": "{env:IC_ABSENT_VARIABLE}" }] }',
    );

    try {
      loadInstanceConfig({});
      throw new Error('expected an unresolved provider baseUrl to fail');
    } catch (error) {
      expect(errorMessage(error)).toMatch(/^providers\[p\]\.baseUrl: /u);
    }
  });

  it('names the model entry whose window or compaction threshold is unusable', () => {
    const modelJson = (extra: string) => `{
      ${SINGLE_PROVIDER_JSON},
      "models": [{ "id": "m", "provider": "p", "providerModelId": "x", ${extra} }]
    }`;

    writeConfig(modelJson('"contextWindowTokens": "{env:IC_NUMERIC}"'));

    try {
      loadInstanceConfig({ IC_NUMERIC: '0' });
      throw new Error('expected a non-positive context window to fail');
    } catch (error) {
      expect(errorMessage(error)).toBe(
        'models[m].contextWindowTokens: must be a positive integer',
      );
    }

    writeConfig(modelJson('"contextWindowTokens": "{env:IC_NUMERIC}"'));

    try {
      loadInstanceConfig({ IC_NUMERIC: '' });
      throw new Error('expected an empty context window to fail');
    } catch (error) {
      expect(errorMessage(error)).toBe(
        'models[m].contextWindowTokens: resolved to an empty value, which is not a valid number',
      );
    }

    writeConfig(
      modelJson(
        '"contextWindowTokens": 1000, "compactionThresholdTokens": "{env:IC_NUMERIC}"',
      ),
    );

    try {
      loadInstanceConfig({ IC_NUMERIC: '0' });
      throw new Error('expected a non-positive compaction threshold to fail');
    } catch (error) {
      expect(errorMessage(error)).toBe(
        'models[m].compactionThresholdTokens: must be a positive integer',
      );
    }

    writeConfig(
      modelJson(
        '"contextWindowTokens": 1000, "compactionThresholdTokens": "{env:IC_NUMERIC}"',
      ),
    );

    try {
      loadInstanceConfig({ IC_NUMERIC: '' });
      throw new Error('expected an empty compaction threshold to fail');
    } catch (error) {
      expect(errorMessage(error)).toBe(
        'models[m].compactionThresholdTokens: resolved to an empty value, which is not a valid number',
      );
    }
  });

  it('omits an unset compaction threshold from the resolved model', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "models": [{ "id": "m", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000 }]
    }`);

    const model = loadInstanceConfig().models[0];
    expect(model).not.toHaveProperty('compactionThresholdTokens');
    expect(model.contextWindowTokens).toBe(1000);
  });
});

describe('loadInstanceConfig — file diagnostics name the exact location', () => {
  /** Runs the loader and returns the message it failed with. */
  function failureMessage(env: NodeJS.ProcessEnv = {}): string {
    try {
      loadInstanceConfig(env);
    } catch (error) {
      return errorMessage(error);
    }

    throw new Error('expected loadInstanceConfig to fail');
  }

  it('reports malformed JSONC at its one-based line and column', () => {
    writeConfig('{\n  "runs": {\n    "timeoutSeconds": ,\n  }\n}');

    expect(failureMessage()).toMatch(
      /^Malformed JSONC in .*stead\.config\.json at line 3, column 23: /u,
    );
  });

  it('reports a top-level value that is not a JSON object', () => {
    writeConfig('[]');

    expect(failureMessage()).toMatch(
      /^Invalid .*stead\.config\.json: top-level value must be a mapping$/u,
    );
  });

  it('reports the FIRST duplicate property, with array elements bracketed', () => {
    writeConfig(`{
      "providers": [{ "id": "p", "type": "openai-responses", "id": "q" }],
      "runs": { "timeoutSeconds": 1, "timeoutSeconds": 2 }
    }`);

    expect(failureMessage()).toMatch(
      /^Invalid .*stead\.config\.json: duplicate property at providers\[0\]\.id$/u,
    );
  });

  it('still finds duplicates in a file carrying comments and trailing commas', () => {
    writeConfig(`{
      // an operator comment the duplicate scan must read past
      "runs": {
        "timeoutSeconds": 1,
        "timeoutSeconds": 2,
      },
    }`);

    expect(failureMessage()).toMatch(
      /duplicate property at runs\.timeoutSeconds$/u,
    );
  });

  it('fails loudly when the config path exists but cannot be read as a file', () => {
    // A directory at the configured path is not "absent" — reporting it as a
    // missing file would silently boot on built-in defaults.
    mkdirSync(path.join(tmpDir, 'stead.config.json'), { recursive: true });

    expect(failureMessage()).toMatch(
      /^Failed to read .*stead\.config\.json: /u,
    );
  });

  it('rewrites a schema failure inside models[] to name the model id', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "models": [
        { "id": "good", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000 },
        { "id": "broken", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000, "surprise": 1 }
      ]
    }`);

    expect(failureMessage()).toContain(
      '/models[broken]/surprise: unrecognized key',
    );
  });

  it('keeps the positional path when the failing model has no usable id', () => {
    writeConfig(`{
      ${SINGLE_PROVIDER_JSON},
      "models": [
        { "id": "", "provider": "p", "providerModelId": "x", "contextWindowTokens": 1000 }
      ]
    }`);

    expect(failureMessage()).toContain('/models/0/id');
  });

  it('reports a root-level schema failure against the root path', () => {
    writeConfig('{ "surprise": 1 }');

    expect(failureMessage()).toContain('/surprise: unrecognized key');
  });
});

describe('loadInstanceConfig — knowledge.root', () => {
  it('trims the resolved root before deciding it is absolute', () => {
    writeConfig('{ "knowledge": { "root": "  /srv/knowledge  " } }');

    expect(loadInstanceConfig().knowledge.root).toBe('/srv/knowledge');
  });

  it('offers knowledge_search only when the root is configured', () => {
    writeConfig('{ "knowledge": { "root": "/srv/knowledge" } }');
    expect(loadInstanceConfig().tools.allowed).toContain('knowledge_search');

    writeConfig('{}');

    expect(loadInstanceConfig().tools.allowed).not.toContain(
      'knowledge_search',
    );
  });

  it('scopes an interpolation failure to knowledge.root', () => {
    writeConfig('{ "knowledge": { "root": "{env:IC_ABSENT_VARIABLE}" } }');

    try {
      loadInstanceConfig({});
      throw new Error('expected an unresolved knowledge.root to fail');
    } catch (error) {
      expect(errorMessage(error)).toMatch(/^knowledge\.root: /u);
    }
  });
});

describe('loadInstanceConfig — mcpServers entries name their own path', () => {
  const stdioServer = (body: string) =>
    `{ "mcpServers": { "web": { "type": "stdio", ${body} } } }`;

  function failureFor(json: string, env: NodeJS.ProcessEnv = {}): string {
    writeConfig(json);

    try {
      loadInstanceConfig(env);
    } catch (error) {
      return errorMessage(error);
    }

    throw new Error('expected the mcpServers entry to fail');
  }

  it('refuses a stdio command that interpolates to nothing', () => {
    expect(
      failureFor(stdioServer('"command": "{env:IC_EMPTY}"'), {
        IC_EMPTY: '',
      }),
    ).toBe('mcpServers.web.command: must be a non-empty string');
  });

  it('reports an interpolation failure without echoing the value', () => {
    const message = failureFor(
      stdioServer('"command": "{env:IC_ABSENT_VARIABLE}"'),
    );

    expect(message).toBe('mcpServers.web.command: interpolation failed');
  });

  it('names the failing argument and environment entry by position and key', () => {
    expect(
      failureFor(
        stdioServer('"command": "run", "args": ["ok", "{env:IC_ABSENT}"]'),
      ),
    ).toBe('mcpServers.web.args[1]: interpolation failed');
    expect(
      failureFor(
        stdioServer('"command": "run", "env": { "TOKEN": "{env:IC_ABSENT}" }'),
      ),
    ).toBe('mcpServers.web.env.TOKEN: interpolation failed');
  });

  it('refuses a remote url that is not absolute http or https without userinfo', () => {
    for (const url of [
      'ftp://example.test/mcp',
      'https://user:pw@example.test/mcp',
      'not-a-url',
    ]) {
      expect(
        failureFor(
          `{ "mcpServers": { "web": { "type": "http", "url": ${JSON.stringify(url)} } } }`,
        ),
      ).toBe(
        'mcpServers.web.url: must be an absolute http or https URL without userinfo',
      );
    }
  });

  it('refuses colliding and transport-owned header names by their full path', () => {
    expect(
      failureFor(`{
        "mcpServers": {
          "web": {
            "type": "http",
            "url": "https://example.test/mcp",
            "headers": { "Authorization": "a", "authorization": "b" }
          }
        }
      }`),
    ).toBe(
      'mcpServers.web.headers.Authorization and mcpServers.web.headers.authorization: header names collide under ASCII case-folding',
    );
    expect(
      failureFor(`{
        "mcpServers": {
          "web": {
            "type": "http",
            "url": "https://example.test/mcp",
            "headers": { "Mcp-Session-Id": "a" }
          }
        }
      }`),
    ).toBe(
      'mcpServers.web.headers.Mcp-Session-Id: transport-owned header cannot be configured',
    );
  });

  it('refuses a header that resolves to whitespace', () => {
    expect(
      failureFor(
        `{
          "mcpServers": {
            "web": {
              "type": "http",
              "url": "https://example.test/mcp",
              "headers": { "X-Token": "{env:IC_BLANK}" }
            }
          }
        }`,
        { IC_BLANK: '   ' },
      ),
    ).toBe(
      'mcpServers.web.headers.X-Token: must resolve to a non-empty string',
    );
  });

  it('collects each interpolated stdio value once as a protected value', () => {
    writeConfig(
      stdioServer(
        '"command": "{env:IC_SECRET}", "args": ["{env:IC_SECRET}", "literal"], "env": { "TOKEN": "{env:IC_OTHER}" }',
      ),
    );

    const web = loadInstanceConfig({
      IC_SECRET: 'shared-secret',
      IC_OTHER: 'other-secret',
    }).mcpServers.web;

    expect(web).toMatchObject({
      type: 'stdio',
      command: 'shared-secret',
      args: ['shared-secret', 'literal'],
      protectedValues: ['shared-secret', 'other-secret'],
    });
  });

  it('omits optional stdio fields the operator did not configure', () => {
    writeConfig(stdioServer('"command": "run"'));

    const web = loadInstanceConfig().mcpServers.web;
    expect(web).toEqual({ type: 'stdio', command: 'run' });
  });
});

describe('resolveConfigPath override hygiene', () => {
  it('trims an explicit override', () => {
    expect(resolveConfigPath({ STEAD_CONFIG_PATH: '  custom.json  ' })).toBe(
      path.join(process.cwd(), 'custom.json'),
    );
  });
});

describe('loadInstanceConfig — configured credential set', () => {
  function credentialsOf(json: string, env: NodeJS.ProcessEnv = {}) {
    writeConfig(json);

    return configuredCredentials(loadInstanceConfig(env));
  }

  it('is empty for a configuration the loader did not build', () => {
    expect(configuredCredentials({ ...BUILT_IN_DEFAULTS })).toEqual([]);
  });

  it('is not a property of the returned configuration', () => {
    writeConfig(
      '{ "providers": [{ "id": "p", "type": "openai-responses", "key": "sk-live-canary-9f3a2b7c" }] }',
    );
    const config = loadInstanceConfig();

    expect(configuredCredentials(config)).toContain('sk-live-canary-9f3a2b7c');
    expect(config).not.toHaveProperty('credentials');
    expect(config).not.toHaveProperty('configuredCredentials');
    expect(
      Object.keys(config).filter((key) => /credential/iu.test(key)),
    ).toEqual(['credentialReferences', 'credentialStore']);
  });

  it('returns a fresh configuration, never the shared built-in defaults', () => {
    const first = loadInstanceConfig();
    const second = loadInstanceConfig();

    expect(first).not.toBe(BUILT_IN_DEFAULTS);
    expect(first).not.toBe(second);
    expect(configuredCredentials(BUILT_IN_DEFAULTS)).toEqual([]);
  });

  it('sorts the set longest first without duplicates', () => {
    writeConfig(`{ "providers": [
      { "id": "a", "type": "openai-responses", "key": "0123456789abcdef" },
      { "id": "b", "type": "openai-responses", "key": "0123456789abcdefX" },
      { "id": "c", "type": "openai-responses", "key": "0123456789abcdef" }
    ] }`);
    const config = loadInstanceConfig();
    const members = configuredCredentials(config);

    expect(members).toEqual(['0123456789abcdefX', '0123456789abcdef']);

    protectStoredValue(config, 'sk-stored-7Qx2Lm9Vb4Rt8Wn3');

    expect(configuredCredentials(config)).toBe(members);
    expect(members).toEqual([
      'sk-stored-7Qx2Lm9Vb4Rt8Wn3',
      '0123456789abcdefX',
      '0123456789abcdef',
    ]);
  });

  it('The account ID, session value, and folder ID are not members', () => {
    writeConfig(`{
      "providers": [
        { "id": "r", "type": "openai-responses", "key": "sk-responses-canary-9f3a2b7c" },
        { "id": "c", "type": "openai-completions", "key": "sk-completions-canary-9f3a2b7c", "baseUrl": "https://endpoint.invalid/v1" },
        { "id": "a", "type": "anthropic-messages", "key": "sk-anthropic-canary-9f3a2b7c" },
        { "id": "x", "type": "openai-codex", "credential": "managed-codex", "headers": { "X-Session-Id": "{session:id}" } },
        { "id": "g", "type": "opencode-go", "key": "sk-opencode-go-canary-9f3a2b7c" },
        { "id": "s", "type": "system-one", "key": "sk-system-one-canary-9f3a2b7c", "baseUrl": "https://system-one.invalid/v1" },
        { "id": "keyless", "type": "openai-responses" }
      ],
      "mcpServers": {
        "remote": {
          "type": "http",
          "url": "https://mcp.example/mcp",
          "headers": { "X-Account-Id": "account-canary-9f3a2b" }
        }
      },
      "webSearch": {
        "engines": [
          { "id": "yandex", "type": "yandex", "key": "yandex-canary-9f3a2b7c", "searchType": "com", "folderId": "b1g-folder-id" }
        ],
        "chain": ["yandex"]
      }
    }`);
    const config = loadInstanceConfig();
    const sessionValue = 'sess-canary-9f3a2b';

    const sessionHeader = renderRequestHeaders(
      config.providers.find((provider) => provider.id === 'x')?.headers ?? {},
      sessionValue,
    );

    const members = configuredCredentials(config);

    expect(sessionHeader.headers['X-Session-Id']).toBe(sessionValue);
    expect(members).toEqual(
      expect.arrayContaining([
        'sk-responses-canary-9f3a2b7c',
        'sk-completions-canary-9f3a2b7c',
        'sk-anthropic-canary-9f3a2b7c',
        'sk-opencode-go-canary-9f3a2b7c',
        'sk-system-one-canary-9f3a2b7c',
        'yandex-canary-9f3a2b7c',
      ]),
    );
    expect(members).not.toContain('account-canary-9f3a2b');
    expect(members).not.toContain(sessionValue);
    expect(members).not.toContain('b1g-folder-id');
  });

  it('takes web search engine keys and not a yandex folderId', () => {
    const members = credentialsOf(
      `{
        "webSearch": {
          "engines": [
            { "id": "brave", "type": "brave", "key": "brave-canary-9f3a2b7c" },
            { "id": "yandex", "type": "yandex", "key": "yandex-canary-9f3a2b7c", "searchType": "com", "folderId": "b1g-folder-id" },
            { "id": "exa", "type": "exa-mcp", "key": "exa-canary-9f3a2b7c" }
          ],
          "chain": ["brave"]
        }
      }`,
    );

    expect(members).toEqual(
      expect.arrayContaining([
        'brave-canary-9f3a2b7c',
        'yandex-canary-9f3a2b7c',
        'exa-canary-9f3a2b7c',
      ]),
    );
    expect(members).not.toContain('b1g-folder-id');
  });

  it('takes a github web adapter token', () => {
    const members = credentialsOf(
      `{ "tools": { "webAdapters": { "github": { "token": "{env:GH_TOKEN}" } } } }`,
      { GH_TOKEN: 'ghp-canary-9f3a2b7c4d8e' },
    );

    expect(members).toEqual(['ghp-canary-9f3a2b7c4d8e']);
  });

  it('takes header substitutions without fallback text or literal text', () => {
    const members = credentialsOf(
      `{
        "providers": [{ "id": "p", "type": "openai-responses", "headers": {
          "Authorization": "Bearer {env:PROVIDER_HDR}",
          "X-Fallback": "{env:NOPE:-fallback-canary-9f3a2b}"
        } }],
        "mcpServers": { "r": { "type": "http", "url": "https://mcp.example/mcp", "headers": {
          "X-Trace": "id={env:MCP_HDR}"
        } } }
      }`,
      {
        PROVIDER_HDR: 'provider-header-canary-9f3a',
        MCP_HDR: 'mcp-header-canary-9f3a',
      },
    );

    expect(members).toEqual(
      expect.arrayContaining([
        'provider-header-canary-9f3a',
        'mcp-header-canary-9f3a',
      ]),
    );
    expect(members).not.toContain('fallback-canary-9f3a2b');
    expect(members.some((member) => member.includes('Bearer'))).toBe(false);
    expect(members.some((member) => member.includes('id='))).toBe(false);
  });

  it('takes system-one header substitutions and no baseUrl credential', () => {
    const members = credentialsOf(
      `{
        "providers": [{
          "id": "s", "type": "system-one", "key": "k",
          "baseUrl": "https://svc:pw-canary-1065-long@system-one.invalid/v1",
          "headers": { "X-Trace": "id={env:S1_HDR}" }
        }]
      }`,
      { S1_HDR: 'system-one-header-canary-9f3a' },
    );

    expect(members).toEqual(['system-one-header-canary-9f3a']);
  });

  it('takes stdio environment substitutions and not command or args substitutions', () => {
    const members = credentialsOf(
      `{
        "mcpServers": { "local": {
          "type": "stdio",
          "command": "run-{env:COMMAND_TOKEN}",
          "args": ["--token={env:ARG_TOKEN}"],
          "env": { "A": "{env:MCP_ENV}" }
        } }
      }`,
      {
        COMMAND_TOKEN: 'command-canary-9f3a2b7c',
        ARG_TOKEN: 'arg-canary-9f3a2b7c',
        MCP_ENV: 'mcp-env-canary-9f3a2b',
      },
    );

    expect(members).toEqual(['mcp-env-canary-9f3a2b']);
  });

  it.each(['providers', 'mcpServers'] as const)(
    'takes no literal credential-shaped header from %s',
    (section) => {
      const headers = JSON.stringify({
        'X-Api-Key': 'literal-header-canary-9f3a',
        'X-Region': 'eu-west-1',
      });

      const json =
        section === 'mcpServers'
          ? `{ "mcpServers": { "r": { "type": "http", "url": "https://mcp.example/mcp", "headers": ${headers} } } }`
          : `{ "providers": [{ "id": "p", "type": "openai-responses", "headers": ${headers} }] }`;

      expect(credentialsOf(json)).toEqual([]);
    },
  );

  it('takes no credential from a provider baseUrl or a remote MCP url', () => {
    const members = credentialsOf(
      `{
        "providers": [
          { "id": "a", "type": "openai-responses", "baseUrl": "https://svc:pw-canary-1065-long@gateway.example/v1?token=qs-canary-1065-long" },
          { "id": "b", "type": "openai-responses", "baseUrl": "{env:GATEWAY_URL}" }
        ],
        "mcpServers": { "r": { "type": "http", "url": "https://mcp.example/mcp?apiKey=qs-canary-1065-long" } }
      }`,
      {
        GATEWAY_URL:
          'https://svc:sub-pw-canary-1065-long@gateway.example/v1?token=sub-qs-canary-1065-long',
      },
    );

    expect(members).toEqual([]);
  });

  it.each(['https:mcp.example/mcp', 'https:/mcp.example/mcp'])(
    'takes no query credential from a remote MCP url in an absolute form: %s',
    (url) => {
      const queried = `${url}?apiKey=qs-canary-1065-long`;

      expect(
        credentialsOf(
          `{ "mcpServers": { "r": { "type": "http", "url": ${JSON.stringify(queried)} } } }`,
        ),
      ).toEqual([]);
    },
  );

  it('A Codex auth document contributes its tokens', () => {
    const authFile = path.join(tmpDir, 'codex-auth.json');
    writeFileSync(
      authFile,
      JSON.stringify({
        tokens: {
          access_token: 'at-1234567890abcdef',
          refresh_token: 'rt-1234567890abcdef',
          id_token: 'id-1234567890abcdef',
        },
        last_refresh: '2026-11-30T12:00:00Z',
      }),
    );

    const members = credentialsOf(
      `{ "providers": [{ "id": "c", "type": "openai-responses", "key": "{path:${authFile}|json:/tokens/access_token}" }] }`,
    );

    expect(members).toEqual(
      expect.arrayContaining([
        'at-1234567890abcdef',
        'rt-1234567890abcdef',
        'id-1234567890abcdef',
      ]),
    );
    expect(members).not.toContain('2026-11-30T12:00:00Z');
  });

  it('takes the POSTGRES_URL password and PGPASSWORD, never the whole URL', () => {
    const url = 'postgres://app:pw%2Fcanary-1065-long@db.example:5432/stead';

    const members = credentialsOf('{}', {
      POSTGRES_URL: url,
      PGPASSWORD: 'pgpass-canary-9f3a2b7c',
    });

    expect(members).toEqual(
      expect.arrayContaining([
        'pw%2Fcanary-1065-long',
        'pw/canary-1065-long',
        'pgpass-canary-9f3a2b7c',
      ]),
    );
    expect(members).not.toContain(url);
    expect(members).not.toContain('app');
  });

  it.each([
    ['multi-host', 'postgres://app:pw-canary-1065-long@h1:5432,h2:5432/stead'],
    [
      'socket',
      'postgres://app:pw-canary-1065-long@/stead?host=/var/run/postgresql',
    ],
  ])('takes the %s POSTGRES_URL password from the raw string', (_form, url) => {
    const members = credentialsOf('{}', { POSTGRES_URL: url });

    expect(members).toEqual(['pw-canary-1065-long']);
  });

  it('does not read POSTGRES_URL from process.env, only from the env given', () => {
    process.env.POSTGRES_URL = 'postgres://app:ambient-password@db/stead';

    try {
      expect(credentialsOf('{}', {})).toEqual([]);
    } finally {
      delete process.env.POSTGRES_URL;
    }
  });

  it.each([
    ['a 15-character provider key', '0123456789abcde', false],
    [
      'a 16-character provider key with 16 distinct characters',
      '0123456789abcdef',
      true,
    ],
    [
      'a 16-character provider key just below 64 bits',
      '0123456789abcdea',
      false,
    ],
    ['a 17-character provider key above 64 bits', '0123456789abcdefX', true],
  ])('applies the G3 gate to %s', (_title, key, kept) => {
    const members = credentialsOf(
      `{ "providers": [{ "id": "p", "type": "openai-responses", "key": ${JSON.stringify(key)} }] }`,
    );

    expect(members).toEqual(kept ? [key] : []);
  });

  it.each([
    [
      'a whitespace-only provider key',
      '{ "providers": [{ "id": "p", "type": "openai-responses", "key": "{env:BLANK}" }] }',
      { BLANK: '   ' },
    ],
    ['a whitespace-only PGPASSWORD', '{}', { PGPASSWORD: '   ' }],
    ['a whitespace-only POSTGRES_URL', '{}', { POSTGRES_URL: '   ' }],
  ])('takes nothing for %s', (_title, json, env) => {
    expect(credentialsOf(json, env)).toEqual([]);
  });

  it.each([
    [
      'knowledge.root, a numeric setting, or a searxng baseUrl',
      `{
        "knowledge": { "root": "{env:KB_ROOT}" },
        "db": { "poolSize": "{env:POOL_SIZE}" },
        "webSearch": { "engines": [{ "id": "s", "type": "searxng", "baseUrl": "{env:SEARXNG_URL}" }], "chain": ["s"] }
      }`,
      {
        KB_ROOT: '/srv/kb',
        POOL_SIZE: '12',
        SEARXNG_URL: 'https://searx.example',
      },
    ],
    [
      'a session rendering',
      '{ "providers": [{ "id": "p", "type": "openai-responses", "headers": { "X-Trace": "{session:id}" } }] }',
      {},
    ],
  ])('takes none of %s', (_title, json, env) => {
    expect(credentialsOf(json, env)).toEqual([]);
  });
});

describe('loadInstanceConfig — credentialStore.keys', () => {
  const keyMaterial = Buffer.from(
    Array.from({ length: 32 }, (_, index) => index + 1),
  );

  const key = keyMaterial.toString('base64');

  it('A short key fails startup', () => {
    const shortKey = Buffer.alloc(16, 23).toString('base64');
    writeConfig('{ "credentialStore": { "keys": ["{env:K}"] } }');
    const configPath = process.env.STEAD_CONFIG_PATH;

    if (configPath === undefined) throw new Error('config path missing');

    let caught: unknown;

    try {
      loadInstanceConfig({ K: shortKey });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(InstanceConfigError);
    expect(caught).toBeInstanceOf(Error);

    if (!(caught instanceof Error)) throw new Error('expected Error instance');
    expect(caught.name).toBe('InstanceConfigError');
    expect(caught.message).toBe(
      'credentialStore.keys[0]: must be base64 of exactly 32 bytes',
    );
    expect(caught.message).not.toContain(shortKey);
  });

  it('loads a valid key via interpolation and adds it to configured credentials', () => {
    writeConfig('{ "credentialStore": { "keys": ["{env:K}"] } }');
    const config = loadInstanceConfig({ K: key });

    expect(config.credentialStore.keys).toEqual([key]);
    expect(configuredCredentials(config)).toContain(key);
  });

  it('A duplicate key fails startup at the duplicate index', () => {
    writeConfig(`{ "credentialStore": { "keys": ["${key}", "${key}"] } }`);

    expect(() => loadInstanceConfig()).toThrow(
      'credentialStore.keys[1]: duplicates an earlier key',
    );
  });

  it('uses an empty key list when the section is absent', () => {
    writeConfig('{}');

    expect(loadInstanceConfig().credentialStore.keys).toEqual([]);
  });

  it('rejects unknown fields under credentialStore', () => {
    writeConfig('{ "credentialStore": { "entries": {} } }');

    expect(() => loadInstanceConfig()).toThrow(
      /credentialStore\/entries: unrecognized key/,
    );
  });

  it('reports the indexed key path when interpolation is missing', () => {
    writeConfig(
      '{ "credentialStore": { "keys": ["{env:ABSENT_CREDENTIAL_KEY}"] } }',
    );
    let caught: unknown;

    try {
      loadInstanceConfig({});
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(InstanceConfigError);
    expect(caught).toBeInstanceOf(Error);

    if (!(caught instanceof Error)) throw new Error('expected Error instance');
    expect(caught.name).toBe('InstanceConfigError');
    expect(caught.message).toBe(
      'credentialStore.keys[0]: required environment variable ABSENT_CREDENTIAL_KEY is not set',
    );
  });
});

describe('loadInstanceConfig — managed provider Credentials', () => {
  it('A provider with a Credential starts without its key', () => {
    writeConfig(
      '{ "providers": [{ "id": "gateway", "type": "openai-responses", "credential": "gw" }] }',
    );

    const config = loadInstanceConfig();
    expect(config.providers[0]).toMatchObject({
      id: 'gateway',
      key: null,
      credential: 'gw',
    });
    expect(config.credentialReferences).toEqual(new Map([['gw', 'api-key']]));
  });

  it('A key and a Credential on one entry fail startup', () => {
    writeConfig(
      '{ "providers": [{ "id": "gateway", "type": "openai-responses", "key": "key", "credential": "gw" }] }',
    );

    try {
      loadInstanceConfig();
      expect.unreachable('expected key and Credential to fail startup');
    } catch (error) {
      expect(errorMessage(error)).toContain('providers[gateway]');
      expect(errorMessage(error)).toContain('key');
      expect(errorMessage(error)).toContain('credential');
    }
  });

  it('A decision provider with a Credential starts', () => {
    writeConfig(`{
      "providers": [{
        "id": "decisions",
        "type": "system-one",
        "credential": "decision-login",
        "baseUrl": "https://decision.example/v1"
      }],
      "decisionModels": [{
        "id": "judge",
        "provider": "decisions",
        "providerModelId": "judge-model"
      }]
    }`);

    const config = loadInstanceConfig();
    expect(config.providers[0]).toMatchObject({
      id: 'decisions',
      credential: 'decision-login',
      key: null,
    });
    expect(config.credentialReferences).toEqual(
      new Map([['decision-login', 'api-key']]),
    );
  });

  it('A blank Credential name fails startup', () => {
    writeConfig(
      '{ "providers": [{ "id": "gateway", "type": "openai-responses", "credential": "  " }] }',
    );
    expect(() => loadInstanceConfig()).toThrow(
      'providers[gateway].credential: must be a nonblank name',
    );
  });

  it('A {credential:gw} header boots and records gw as api-key', () => {
    writeConfig(`{
      "providers": [{
        "id": "gateway",
        "type": "openai-responses",
        "headers": { "X-Gateway-Key": "{credential:gw}" }
      }]
    }`);
    const config = loadInstanceConfig();
    expect(config.providers[0]?.headers['X-Gateway-Key']).toEqual([
      { credential: 'gw' },
    ]);
    expect(config.credentialReferences).toEqual(new Map([['gw', 'api-key']]));
  });

  it('OpenCode Go provider requires a key or Credential', () => {
    writeConfig('{ "providers": [{ "id": "go", "type": "opencode-go" }] }');
    expect(() => loadInstanceConfig()).toThrow('providers[go].key');
  });

  it.each([{}, { key: '' }])('The default endpoint needs a key', (entry) => {
    writeConfig(
      JSON.stringify({
        providers: [{ id: 'rank', type: 'cohere-rerank', ...entry }],
      }),
    );

    expect(() => loadInstanceConfig()).toThrow('providers[rank].key');
  });

  it('System One provider requires a key and a base URL', () => {
    writeConfig(
      '{ "providers": [{ "id": "decisions", "type": "system-one", "baseUrl": "https://decision.example/v1" }] }',
    );
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
    writeConfig(
      '{ "providers": [{ "id": "decisions", "type": "system-one", "credential": "decision-login" }] }',
    );
    expect(() => loadInstanceConfig()).toThrow(InstanceConfigError);
  });
});
