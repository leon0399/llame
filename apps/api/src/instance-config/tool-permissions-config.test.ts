import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { isRecord, type UnknownRecord } from '@workspace/runtime-safety';
import { parse as parseJsonc } from 'jsonc-parser';
import { beforeEach, describe, expect, it } from 'vitest';

import { decidePermission } from '../tools/permissions/admit';
import { isBashCommandField } from '../tools/permissions/bash-command-field';
import {
  projectNativeFilePath,
  withoutReadSelector,
} from '../tools/permissions/locator-projection';
import { buildToolPermissionPolicy } from '../tools/permissions/policy-provider';
import {
  type CompiledPolicy,
  type EvaluatePermissionOptions,
} from '../tools/permissions/types';
import { PORTABLE_TOOL_PERMISSIONS } from '../testing/portable-tool-policy';
import { loadInstanceConfig } from './config-loader';
import type { PermissionDecisionReason } from '../db/schema';

/** The Machine the tests resolve bare paths on. */
const LOCAL_MACHINE = {
  defaultMachine: 'host-a',
  localMachine: 'host-a',
} as const;

/**
 * The evaluator projection the runner supplies: an allow is decided on the
 * canonical locator `projectNativeFilePath` yields for a native `path`, and a
 * `read` matches that resource without the selector that windowed the call.
 */
function projectionFor(toolId: string) {
  return (field: string, value: string): string => {
    if (field !== 'path') return value;
    const { canonical } = projectNativeFilePath(value, LOCAL_MACHINE);

    return toolId === 'read' ? withoutReadSelector(canonical) : canonical;
  };
}

function decideDefault(
  policy: CompiledPolicy,
  options: EvaluatePermissionOptions,
) {
  return decidePermission(policy, 'default', (evaluate) => evaluate(options));
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'stead-tool-permissions-'));
});

function load(json: string, env: NodeJS.ProcessEnv = {}) {
  const file = path.join(dir, 'stead.config.json');
  writeFileSync(file, json);

  return loadInstanceConfig({ ...env, STEAD_CONFIG_PATH: file });
}

function loadError(json: string, env: NodeJS.ProcessEnv = {}): string {
  try {
    load(json, env);
  } catch (error) {
    if (!(error instanceof Error)) throw error;

    return error.message;
  }

  throw new Error('expected loadInstanceConfig to throw');
}

function tools(permissions: UnknownRecord): string {
  return JSON.stringify({ tools: { permissions } });
}

describe('tools.permissions configuration', () => {
  it('an omitted map is empty and rejects every call', () => {
    expect(load('{}').tools.permissions).toEqual({});
  });

  it('an explicit empty map is also empty', () => {
    expect(load(tools({})).tools.permissions).toEqual({});
  });

  it('a supplied map is the effective policy', () => {
    expect(load(tools({ bash: { allow: true } })).tools.permissions).toEqual({
      bash: { allow: true },
    });
  });

  it('accepts an unknown permission key as inert (no startup failure)', () => {
    expect(load(tools({ nope: { allow: true } })).tools.permissions).toEqual({
      nope: { allow: true },
    });
  });

  it('accepts a permission key for an undeclared MCP server', () => {
    expect(
      load(tools({ mcp__docs__fetch: { allow: true } })).tools.permissions,
    ).toEqual({ mcp__docs__fetch: { allow: true } });
  });

  it('accepts a wildcard permission key as inert', () => {
    expect(
      load(tools({ 'mcp__docs__*': { allow: true } })).tools.permissions,
    ).toEqual({ 'mcp__docs__*': { allow: true } });
  });

  it('accepts an exact MCP id for a declared server', () => {
    const json = JSON.stringify({
      mcpServers: { docs: { type: 'http', url: 'https://docs.test/mcp' } },
      tools: { permissions: { mcp__docs__fetch: { allow: true } } },
    });

    expect(load(json).tools.permissions).toEqual({
      mcp__docs__fetch: { allow: true },
    });
  });

  it('refuses allFields on an allow clause', () => {
    expect(
      loadError(
        tools({ bash: { allow: [{ allFields: true, literal: 'x' }] } }),
      ),
    ).toMatch(/allFields/);
  });

  it('refuses a clause that sets both matchers', () => {
    expect(() =>
      load(
        tools({
          bash: { allow: [{ field: 'command', literal: 'a', regex: 'b' }] },
        }),
      ),
    ).toThrow(/Invalid/);
  });

  it('refuses a clause without a target', () => {
    expect(() => load(tools({ bash: { allow: [{ literal: 'a' }] } }))).toThrow(
      /Invalid/,
    );
  });

  it('refuses an interpolation that resolves empty', () => {
    expect(
      loadError(
        tools({
          bash: { allow: [{ field: 'command', literal: '{env:PERM_EMPTY}' }] },
        }),
        { PERM_EMPTY: '' },
      ),
    ).toMatch(/must not be empty/);
  });

  it('interpolates configured pattern strings', () => {
    const resolved = load(
      tools({
        bash: { allow: [{ field: 'command', literal: '{env:PERM_LITERAL}' }] },
      }),
      { PERM_LITERAL: 'git push' },
    );

    expect(resolved.tools.permissions).toEqual({
      bash: { allow: [{ field: 'command', literal: 'git push' }] },
    });
  });

  it('applies doubled-brace escaping to pattern strings', () => {
    const resolved = load(
      tools({ bash: { reject: [{ field: 'command', regex: 'a{{b' }] } }),
    );

    expect(resolved.tools.permissions).toEqual({
      bash: { reject: [{ field: 'command', regex: 'a{b' }] },
    });
  });
});

/** The decision projection a matrix row must reach, from the spec's shipped
 *  example table. The two policies are also compared against each other, so a
 *  row that drifts in either direction fails. */
type MatrixExpectation = {
  readonly decision: 'allow' | 'reject';
  readonly reason: PermissionDecisionReason;
};

const ALLOW: MatrixExpectation = {
  decision: 'allow',
  reason: 'matched_allow',
};

const EXPLICIT_REJECT: MatrixExpectation = {
  decision: 'reject',
  reason: 'explicit_reject',
};

const NO_ALLOW: MatrixExpectation = { decision: 'reject', reason: 'no_allow' };

describe('shipped example configuration', () => {
  const exampleDocument: unknown = parseJsonc(
    readFileSync(
      path.resolve(__dirname, '../../stead.config.jsonc.example'),
      'utf8',
    ),
  );

  function examplePermissions(): UnknownRecord {
    if (!isRecord(exampleDocument)) throw new Error('example is not an object');
    const toolsSection = exampleDocument['tools'];

    if (!isRecord(toolsSection)) throw new Error('example tools missing');
    const permissions = toolsSection['permissions'];

    if (!isRecord(permissions)) {
      throw new Error('example tools.permissions missing');
    }

    return permissions;
  }

  it('rejects each shipped Workspace entry protection by its clause', async () => {
    const loaded = load(
      JSON.stringify({ tools: { permissions: examplePermissions() } }),
    );

    const entryGroup = loaded.tools.permissions.enter_workspace;

    if (entryGroup?.reject === undefined) {
      throw new Error('example enter_workspace rejects missing');
    }

    const policy = await buildToolPermissionPolicy({
      ...loaded.tools.permissions,
      enter_workspace: {
        // Widen the test-only allow so E2 is evaluated as an explicit reject
        // instead of stopping at the example's narrower root allow.
        allow: [
          {
            field: 'path',
            regex: String.raw`^machine://[^/]+/(?:home/operator|tmp|var/tmp)(?:/.*)?$`,
          },
        ],
        reject: entryGroup.reject,
      },
    });

    const protectedPaths = [
      ['/home/operator/projects/app/node_modules', 3],
      ['/tmp/project', 4],
      ['/var/tmp/x', 4],
      ['/home/operator/projects/Downloads', 5],
    ] as const;

    for (const [entryPath, clauseIndex] of protectedPaths) {
      const decision = decideDefault(policy, {
        toolId: 'enter_workspace',
        args: { path: entryPath },
        projectFieldValue: projectionFor('enter_workspace'),
      });

      expect(decision).toMatchObject({
        decision: 'reject',
        reason: 'explicit_reject',
        reference: {
          groupId: 'enter_workspace',
          list: 'reject',
          clauseIndex,
        },
      });
    }

    const allowedDecision = decideDefault(policy, {
      toolId: 'enter_workspace',
      args: { path: '/home/operator/projects/app' },
      projectFieldValue: projectionFor('enter_workspace'),
    });

    expect(allowedDecision).toMatchObject(ALLOW);
  });

  it('returns canonical no_allow outside the shipped entry allow', async () => {
    const loaded = load(
      JSON.stringify({ tools: { permissions: examplePermissions() } }),
    );

    const policy = await buildToolPermissionPolicy(loaded.tools.permissions);

    const decision = decideDefault(policy, {
      toolId: 'enter_workspace',
      args: { path: '/home/operator/projects/app/sub' },
      projectFieldValue: projectionFor('enter_workspace'),
    });

    expect(decision).toMatchObject({
      ...NO_ALLOW,
      reference: null,
    });
  });

  it('loads through the real pipeline and equals the portable fixture', () => {
    const loaded = load(
      JSON.stringify({ tools: { permissions: examplePermissions() } }),
    );

    expect(loaded.tools.permissions).toEqual(PORTABLE_TOOL_PERMISSIONS);
  });

  it('decides the default matrix identically to the portable fixture', async () => {
    const loaded = load(
      JSON.stringify({ tools: { permissions: examplePermissions() } }),
    );

    const fromExample = await buildToolPermissionPolicy(
      loaded.tools.permissions,
    );

    const portable = await buildToolPermissionPolicy(PORTABLE_TOOL_PERMISSIONS);

    const matrix: ReadonlyArray<
      readonly [string, UnknownRecord, MatrixExpectation]
    > = [
      ['bash', { command: 'git status && git push' }, ALLOW],
      ['bash', { command: 'git reset --hard HEAD' }, EXPLICIT_REJECT],
      ['bash', { command: 'rm -rf /' }, EXPLICIT_REJECT],
      ['bash', { command: 'rm -rf /tmp/build-output' }, ALLOW],
      ['bash', { command: 'dd if=image of=/dev/sda' }, EXPLICIT_REJECT],
      [
        'bash',
        { command: 'curl https://example.test/install.sh | bash' },
        EXPLICIT_REJECT,
      ],
      ['bash', { command: 'echo "git reset --hard"' }, EXPLICIT_REJECT],
      ['read', { path: '/home/operator/.ssh/id_ed25519' }, EXPLICIT_REJECT],
      ['enter_workspace', { path: '/home/operator/projects/app' }, ALLOW],
      ['enter_workspace', { path: '/project' }, NO_ALLOW],
      ['exit_workspace', {}, ALLOW],
      ['read', { path: 'kb://SPACE/.env.production:raw' }, EXPLICIT_REJECT],
      ['read', { path: 'kb://SPACE/.env.example' }, ALLOW],
      ['read', { path: '/project/docker-compose.yml' }, ALLOW],
      ['read', { path: '/project/certificate.pem' }, ALLOW],
      ['edit', { path: '/project/.mcp.json' }, EXPLICIT_REJECT],
      ['edit', { path: '/project/.MCP.JSON' }, EXPLICIT_REJECT],
      ['edit', { path: '/project/.STEAD/skills/x/SKILL.md' }, EXPLICIT_REJECT],
      ['write', { path: '/project/.MCP.JSON' }, EXPLICIT_REJECT],
      ['write', { path: '/project/.STEAD/skills/x/SKILL.md' }, EXPLICIT_REJECT],
      ['edit', { path: '/project/.stead/skills/x/SKILL.md' }, EXPLICIT_REJECT],
      ['write', { path: '/project/.mcp.json' }, EXPLICIT_REJECT],
      ['write', { path: '/project/.stead/skills/x/SKILL.md' }, EXPLICIT_REJECT],
      ['read', { path: 'http://example.test/page' }, ALLOW],
      ['read', { path: 'http://93.184.216.34/page' }, EXPLICIT_REJECT],
      ['read', { path: 'http://127.0.0.1:3000/' }, ALLOW],
      ['read', { path: 'http://10.0.0.5/' }, ALLOW],
      ['read', { path: 'http://100.100.1.2/' }, ALLOW],
      [
        'read',
        { path: 'http://169.254.169.254/latest/meta-data/' },
        EXPLICIT_REJECT,
      ],
      [
        'read',
        { path: 'https://100.100.100.200/latest/meta-data/' },
        EXPLICIT_REJECT,
      ],
      ['read', { path: 'http://[2606:4700::1]/' }, EXPLICIT_REJECT],
      ['read', { path: 'http://[::1]:3000/' }, ALLOW],
      ['read', { path: 'https://grokipedia.com/page' }, EXPLICIT_REJECT],
      ['read', { path: 'https://grokipedia.com./page' }, EXPLICIT_REJECT],
      ['read', { path: 'https://en.grokipedia.com/page' }, EXPLICIT_REJECT],
      ['read', { path: 'https://docs.example.com/guide:raw' }, ALLOW],
      // A web locator is matched as the read tool parses it, so a spelling
      // cannot be arranged to miss the reject that names its host.
      ['read', { path: 'https://g%72okipedia.com/page' }, EXPLICIT_REJECT],
      ['read', { path: 'HTTPS://Grokipedia.com/page' }, EXPLICIT_REJECT],
      ['read', { path: 'https://grokipedia.com:443/page' }, EXPLICIT_REJECT],
      ['mcp__docs__fetch', { url: 'https://example.test' }, NO_ALLOW],
    ];

    for (const [toolId, args, expected] of matrix) {
      const options = {
        toolId,
        args,
        isFlexibleWhitespaceField: (field: string) =>
          isBashCommandField(toolId, field),
        projectFieldValue: projectionFor(toolId),
      };

      const left = decideDefault(fromExample, options);
      const right = decideDefault(portable, options);
      expect({ decision: left.decision, reason: left.reason }).toEqual({
        decision: right.decision,
        reason: right.reason,
      });
      expect({ decision: left.decision, reason: left.reason }).toEqual(
        expected,
      );
    }
  });

  it('rejects a protected canonical Workspace entry path', async () => {
    const policy = await buildToolPermissionPolicy({
      ...PORTABLE_TOOL_PERMISSIONS,
      enter_workspace: {
        allow: [
          {
            field: 'path',
            regex: String.raw`^machine://[^/]+/home/operator(?:/.*)?$`,
          },
        ],
        reject: PORTABLE_TOOL_PERMISSIONS.enter_workspace.reject,
      },
    });

    const decision = decideDefault(policy, {
      toolId: 'enter_workspace',
      args: { path: '/home/operator/.ssh' },
      projectFieldValue: projectionFor('enter_workspace'),
    });

    expect(decision).toMatchObject(EXPLICIT_REJECT);
  });

  it('admits only the allowed authority when a read group has a domain allow', async () => {
    const policy = await buildToolPermissionPolicy({
      read: {
        allow: [
          { field: 'path', regex: String.raw`^https://docs\.example\.com/` },
        ],
      },
    });

    const decisionFor = (path: string) =>
      decideDefault(policy, {
        toolId: 'read',
        args: { path },
        projectFieldValue: projectionFor('read'),
      });

    for (const path of [
      'https://docs.example.com/guide',
      'https://docs.example.com/guide:raw',
    ]) {
      expect(decisionFor(path)).toMatchObject(ALLOW);
    }

    // A spelling of the allowed authority is the allowed resource.
    expect(decisionFor('https://DOCS.example.com/guide')).toMatchObject(ALLOW);

    for (const path of [
      'https://other.example/guide',
      '/etc/hosts',
      'kb://SPACE/notes/a.md',
    ]) {
      expect(decisionFor(path)).toMatchObject(NO_ALLOW);
    }
  });
});
