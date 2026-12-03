import { describe, expect, it } from 'vitest';

import { createPromptImportsItem } from '../chats/prompt-imports-item';
import { KnowledgeFilesystemError } from '../knowledge/knowledge-filesystem';
import { formatMachineLocator } from '../machines/machine-locator';
import { readLocatorSchemes } from '../tools/native-files';
import { type ToolResult } from '../tools/types';
import {
  MAX_PROMPT_IMPORT_BYTES,
  PROMPT_IMPORT_WORK_MS,
  resolvePromptImports,
} from './prompt-imports';
import type { PermissionDecision } from '../db/schema';

type HarnessOptions = {
  readonly workspaceRoot?: string | undefined;
  /** `machines.local` and `machines.default` of the harness's process. */
  readonly localMachine?: string;
  readonly defaultMachine?: string;
  readonly knowledgeAvailable?: boolean;
  readonly machineAvailable?: boolean;
  readonly sshAvailable?: boolean;
  /** Host paths this process's Machine answers as existing. */
  readonly existing?: ReadonlyArray<string>;
  /** Machine targets a probe finds, keyed `<name>` + absolute Machine path. */
  readonly machine?: Readonly<Record<string, string>>;
  /** Selector-free `kb://` locators a probe finds, with their canonical form. */
  readonly knowledge?: Readonly<Record<string, string>>;
  /** Selector-free `media://` locators the owner stores. */
  readonly media?: ReadonlyArray<string>;
  readonly reject?: (path: string) => boolean;
  readonly body?: (path: string) => string;
  readonly result?: (path: string) => ToolResult;
  readonly probeCostMs?: number;
  readonly readCostMs?: number;
  /** The admission decision a read reports. */
  readonly admission?: (path: string) => PermissionDecision | undefined;
  /** Runs as a read starts; may abort the Run mid-read. */
  readonly onRead?: (path: string, controller: AbortController) => void;
  /** Runs as a host probe starts; may abort the Run mid-probe. */
  readonly onProbe?: (controller: AbortController) => void;
  /** Overrides the Knowledge probe for cancellation and failure cases. */
  readonly probeKnowledge?: (locator: string) => Promise<string | undefined>;
  /** Overrides the Machine probe for an unreachable Machine. */
  readonly probeMachine?: (
    name: string,
    path: string,
  ) => Promise<string | undefined>;
};

const OK: ToolResult = { status: 'success', truncated: false };

/** The canonical locator of one host path on the harness's own Machine. */
function local(path: string): string {
  const locator = formatMachineLocator('host-a', path);

  if (locator === undefined)
    throw new Error(`the harness cannot address ${path}`);

  return locator;
}

function createHarness(options: HarnessOptions = {}) {
  let now = 1000;

  const calls = {
    admits: new Array<string>(),
    hostProbes: new Array<string>(),
    machineProbes: new Array<{ name: string; path: string }>(),
    knowledgeProbes: new Array<string>(),
    mediaProbes: new Array<string>(),
    reads: new Array<{ path: string; ordinal: number }>(),
    /** The entry locator each read was issued for, in read order. */
    readLocators: new Array<string>(),
  };

  const existing = new Set(options.existing ?? []);
  const controller = new AbortController();

  const run = (text: string) =>
    resolvePromptImports({
      text,
      signal: controller.signal,
      workspaceRoot: '/repo',
      localMachine: 'host-a',
      defaultMachine: 'host-a',
      knowledgeAvailable: true,
      machineAvailable: true,
      sshAvailable: true,
      ...options,
      admitsRead: (path) => {
        calls.admits.push(path);

        return !(options.reject?.(path) ?? false);
      },
      probeMachine: (name, path) => {
        // A host target probes this process's own Machine exactly as any
        // other Machine does, through its daemon.
        if (name === 'host-a') calls.hostProbes.push(path);
        else calls.machineProbes.push({ name, path });
        now += options.probeCostMs ?? 0;
        options.onProbe?.(controller);

        return (
          options.probeMachine?.(name, path) ??
          Promise.resolve(
            options.machine?.[`${name}${path}`] ??
              (name === 'host-a' && existing.has(path)
                ? local(path)
                : undefined),
          )
        );
      },
      probeKnowledge: (locator) => {
        calls.knowledgeProbes.push(locator);
        now += options.probeCostMs ?? 0;

        return (
          options.probeKnowledge?.(locator) ??
          Promise.resolve(options.knowledge?.[locator])
        );
      },
      probeMedia: (locator) => {
        calls.mediaProbes.push(locator);
        now += options.probeCostMs ?? 0;

        return Promise.resolve(
          options.media?.includes(locator) === true ? locator : undefined,
        );
      },
      readImport: (path, ordinal, locator) => {
        calls.reads.push({ path, ordinal });
        calls.readLocators.push(locator);
        now += options.readCostMs ?? 0;
        options.onRead?.(path, controller);

        return Promise.resolve({
          result: options.result?.(path) ?? OK,
          text: options.body?.(path) ?? `body of ${path}`,
          admission: options.admission?.(path),
        });
      },
      nowMs: () => now,
    });

  return { calls, controller, run };
}

function tokens(count: number, make: (index: number) => string): string {
  return Array.from({ length: count }, (_, index) => `@${make(index)}`).join(
    ' ',
  );
}

describe('resolvePromptImports marker cap', () => {
  it('probes at most 64 markers and neither probes nor lists the 65th', async () => {
    const { calls, run } = createHarness();

    const result = await run(tokens(65, (index) => `f${index}.md`));

    expect(calls.hostProbes).toHaveLength(64);
    expect(calls.hostProbes).not.toContain('/repo/f64.md');
    expect(calls.admits).not.toContain('/repo/f64.md');
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('lists only the 64 markers within the cap as omitted', async () => {
    const { calls, run } = createHarness();

    const result = await run(tokens(70, (index) => `https://x.test/${index}`));

    expect(calls.reads).toHaveLength(8);
    expect(result.omitted).toEqual(
      Array.from({ length: 56 }, (_, index) => ({
        target: `https://x.test/${index + 8}`,
      })),
    );
    expect(result.omitted).not.toContainEqual({ target: 'https://x.test/64' });
  });

  it('lists nothing for nine prose tokens', async () => {
    const { calls, run } = createHarness();

    const result = await run(tokens(9, (index) => `leo${index}`));

    expect(calls.hostProbes).toHaveLength(9);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('keeps `ping @leo` prose when no such path exists', async () => {
    const { calls, run } = createHarness();

    const result = await run('ping @leo');

    expect(calls.admits).toEqual([local('/repo/leo')]);
    expect(calls.hostProbes).toEqual(['/repo/leo']);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('ignores an e-mail address', async () => {
    const { calls, run } = createHarness();

    const result = await run('write to leo@example.com');

    expect(calls.admits).toEqual([]);
    expect(calls.hostProbes).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });
});

describe('resolvePromptImports resolution', () => {
  it('projects a relative target on the workspace and keeps its selector', async () => {
    const { calls, run } = createHarness({ existing: ['/repo/README.md'] });

    const result = await run('see @README.md:30-35');

    expect(calls.admits).toEqual(['machine://host-a/repo/README.md:30-35']);
    expect(calls.hostProbes).toEqual([
      '/repo/README.md:30-35',
      '/repo/README.md',
    ]);
    expect(calls.reads).toEqual([
      { path: 'machine://host-a/repo/README.md:30-35', ordinal: 0 },
    ]);
    expect(result.outcomes).toEqual([
      {
        locator: 'README.md:30-35',
        resolved: 'machine://host-a/repo/README.md',
        outcome: 'imported',
        body: 'body of machine://host-a/repo/README.md:30-35',
      },
    ]);
  });

  it('probes a literal file named like a selector as itself', async () => {
    const { calls, run } = createHarness({
      existing: ['/tmp/x.md:10-12', '/tmp/x.md'],
    });

    const result = await run('@/tmp/x.md:10-12');

    expect(calls.hostProbes).toEqual(['/tmp/x.md:10-12']);
    expect(calls.reads).toEqual([
      { path: 'machine://host-a/tmp/x.md:10-12', ordinal: 0 },
    ]);
    expect(result.outcomes[0]).toMatchObject({
      resolved: 'machine://host-a/tmp/x.md%3A10-12',
      literal: true,
      outcome: 'imported',
    });
  });

  it('marks no target literal when the literal probe finds nothing', async () => {
    const { run } = createHarness({ existing: ['/tmp/a.md'] });

    const result = await run('@/tmp/a.md:10-12');

    expect(result.outcomes[0]).not.toHaveProperty('literal');
    expect(result.outcomes[0]).toMatchObject({
      resolved: 'machine://host-a/tmp/a.md',
      outcome: 'imported',
    });
  });

  it('keeps a selector the grammar refuses, for the label step to print as written', async () => {
    const { calls, run } = createHarness({ existing: ['/repo/notes.md'] });

    const result = await run('@notes.md:L-5');

    expect(calls.hostProbes).toEqual(['/repo/notes.md:L-5', '/repo/notes.md']);
    expect(result.outcomes[0]).toMatchObject({
      locator: 'notes.md:L-5',
      resolved: 'machine://host-a/repo/notes.md',
      outcome: 'imported',
    });
    expect(result.outcomes[0]).not.toHaveProperty('literal');
  });

  it('probes a selector-free path once', async () => {
    const { calls, run } = createHarness({ existing: ['/tmp/a.md'] });

    await run('@/tmp/a.md');

    expect(calls.hostProbes).toEqual(['/tmp/a.md']);
  });

  it('keeps an absolute target as written, not under the workspace', async () => {
    const { calls, run } = createHarness({ existing: ['/etc/notes.md'] });

    await run('@/etc/notes.md');

    expect(calls.admits).toEqual(['machine://host-a/etc/notes.md']);
    expect(calls.reads).toEqual([
      { path: 'machine://host-a/etc/notes.md', ordinal: 0 },
    ]);
  });

  it('decodes a file alias for the probe and submits the canonical locator', async () => {
    const { calls, run } = createHarness({ existing: ['/tmp/a b.md'] });

    const result = await run('@file:///tmp/a%20b.md');

    expect(calls.admits).toEqual(['machine://host-a/tmp/a b.md']);
    expect(calls.hostProbes).toEqual(['/tmp/a b.md']);
    expect(calls.reads).toEqual([
      { path: 'machine://host-a/tmp/a b.md', ordinal: 0 },
    ]);
    expect(result.outcomes[0]).toMatchObject({
      locator: 'file:///tmp/a%20b.md',
      resolved: 'machine://host-a/tmp/a b.md',
    });
  });

  it('keeps a malformed file alias prose', async () => {
    const { calls, run } = createHarness();

    const result = await run('@file://remote.example/etc/a.md');

    expect(calls.admits).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('probes the selector-free Knowledge locator and records its canonical form', async () => {
    const { calls, run } = createHarness({
      knowledge: { 'kb://notes/a.md': 'kb://space-1/a.md' },
    });

    const result = await run('@kb://notes/a.md:3-4');

    expect(calls.admits).toEqual(['kb://notes/a.md:3-4']);
    expect(calls.knowledgeProbes).toEqual(['kb://notes/a.md']);
    expect(calls.reads).toEqual([{ path: 'kb://notes/a.md:3-4', ordinal: 0 }]);
    expect(result.outcomes).toEqual([
      {
        locator: 'kb://notes/a.md:3-4',
        resolved: 'kb://space-1/a.md',
        outcome: 'imported',
        body: 'body of kb://notes/a.md:3-4',
      },
    ]);
  });

  it('keeps a missing admitted Knowledge target prose', async () => {
    const { calls, run } = createHarness();

    const result = await run('@kb://notes/missing.md');

    expect(calls.knowledgeProbes).toEqual(['kb://notes/missing.md']);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('reads skill and web targets without a pre-evaluation or probe', async () => {
    const { calls, run } = createHarness();

    const result = await run(
      '@skill://review @https://github.com/usestead/stead/issues/1029:outline',
    );

    expect(calls.admits).toEqual([]);
    expect(calls.hostProbes).toEqual([]);
    expect(calls.knowledgeProbes).toEqual([]);
    expect(calls.reads).toEqual([
      { path: 'skill://review', ordinal: 0 },
      {
        path: 'https://github.com/usestead/stead/issues/1029:outline',
        ordinal: 1,
      },
    ]);
    expect(result.outcomes).toHaveLength(2);

    for (const outcome of result.outcomes) {
      expect(outcome).not.toHaveProperty('resolved');
    }
  });

  it('numbers each read by the target position among distinct markers', async () => {
    const { calls, run } = createHarness();

    await run('@https://a.test/x @leo @https://b.test/y');

    expect(calls.reads.map((read) => read.ordinal)).toEqual([0, 2]);
  });

  const proseCases: Array<[string, HarnessOptions, string]> = [
    [
      'a relative target without a workspace',
      { workspaceRoot: undefined },
      'a.md',
    ],
    [
      'a kb target without a Knowledge root',
      { knowledgeAvailable: false },
      'kb://notes/a.md',
    ],
    ['a home path', {}, '~/a.md'],
    ['an unknown scheme', {}, 'ftp://x.test/a.md'],
  ];

  it.each(proseCases)('keeps %s prose', async (_name, options, target) => {
    const { calls, run } = createHarness({
      ...options,
      existing: ['/repo/a.md', '/tmp/a.md'],
      knowledge: { 'kb://notes/a.md': 'kb://s/a.md' },
    });

    const result = await run(`@${target}`);

    expect(calls.admits).toEqual([]);
    expect(calls.hostProbes).toEqual([]);
    expect(calls.knowledgeProbes).toEqual([]);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it.each([
    ['an absolute path', '/tmp/a.md'],
    ['a file alias', 'file:///tmp/a.md'],
    ['a relative target', 'a.md'],
  ])('keeps %s the Machine does not answer prose', async (_name, target) => {
    const { calls, run } = createHarness({ existing: [] });

    const result = await run(`@${target}`);

    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('does not follow markers inside an imported body', async () => {
    const { calls, run } = createHarness({
      existing: ['/repo/a.md'],
      body: () => 'see @b.md and @https://x.test/n',
    });

    await run('@a.md');

    expect(calls.reads).toHaveLength(1);
    expect(calls.hostProbes).toEqual(['/repo/a.md']);
  });
});

describe('resolvePromptImports Machine targets', () => {
  const MACHINE = 'machine://dev/notes/a.md';

  it('probes the Machine once and reads the canonical locator', async () => {
    const { calls, run } = createHarness({
      machine: { 'dev/notes/a.md': MACHINE },
    });

    const result = await run(`read @${MACHINE}`);

    expect(calls.admits).toEqual([MACHINE]);
    expect(calls.machineProbes).toEqual([{ name: 'dev', path: '/notes/a.md' }]);
    expect(calls.hostProbes).toEqual([]);
    expect(calls.knowledgeProbes).toEqual([]);
    expect(calls.reads).toEqual([{ path: MACHINE, ordinal: 0 }]);
    expect(calls.readLocators).toEqual([MACHINE]);
    expect(result).toEqual({
      outcomes: [
        {
          locator: MACHINE,
          resolved: MACHINE,
          outcome: 'imported',
          body: `body of ${MACHINE}`,
        },
      ],
      omitted: [],
    });
  });

  it('canonicalizes an uppercase and percent-encoded locator for the read', async () => {
    const canonical = 'machine://dev/notes/a b.md';

    const { calls, run } = createHarness({
      machine: { 'dev/notes/a b.md': canonical },
    });

    const result = await run('@Machine://Dev/notes/a%20b.md');

    expect(calls.admits).toEqual([canonical]);
    expect(calls.machineProbes).toEqual([
      { name: 'dev', path: '/notes/a b.md' },
    ]);
    expect(calls.reads).toEqual([{ path: canonical, ordinal: 0 }]);
    expect(calls.readLocators).toEqual(['Machine://Dev/notes/a%20b.md']);
    expect(result.outcomes).toEqual([
      {
        locator: 'Machine://Dev/notes/a%20b.md',
        resolved: canonical,
        outcome: 'imported',
        body: `body of ${canonical}`,
      },
    ]);
  });

  it('probes the literal Machine path first, then the selector-free path, and reads the selector-bearing locator', async () => {
    const { calls, run } = createHarness({
      machine: { 'dev/notes/a.md': MACHINE },
    });

    const result = await run(`@${MACHINE}:10-12`);

    expect(calls.admits).toEqual([`${MACHINE}:10-12`]);
    expect(calls.machineProbes).toEqual([
      { name: 'dev', path: '/notes/a.md:10-12' },
      { name: 'dev', path: '/notes/a.md' },
    ]);
    expect(calls.reads).toEqual([{ path: `${MACHINE}:10-12`, ordinal: 0 }]);
    expect(result.outcomes).toEqual([
      {
        locator: `${MACHINE}:10-12`,
        resolved: MACHINE,
        outcome: 'imported',
        body: `body of ${MACHINE}:10-12`,
      },
    ]);
  });

  it('projects a relative marker through a Machine Workspace root', async () => {
    const target = 'machine://dev/work/repo/notes/a.md';

    const { calls, run } = createHarness({
      workspaceRoot: 'machine://dev/work/repo',
      machine: { 'dev/work/repo/notes/a.md': target },
    });

    const result = await run('see @notes/a.md');

    expect(calls.admits).toEqual([target]);
    expect(calls.machineProbes).toEqual([
      { name: 'dev', path: '/work/repo/notes/a.md' },
    ]);
    expect(calls.reads).toEqual([{ path: target, ordinal: 0 }]);
    expect(result.outcomes).toEqual([
      {
        locator: 'notes/a.md',
        resolved: target,
        outcome: 'imported',
        body: `body of ${target}`,
      },
    ]);
  });

  it('plans a bare absolute marker on the root’s Machine', async () => {
    const { calls, run } = createHarness({
      workspaceRoot: 'machine://dev/work/repo',
      machine: { 'dev/etc/notes.md': 'machine://dev/etc/notes.md' },
    });

    await run('@/etc/notes.md');

    expect(calls.admits).toEqual(['machine://dev/etc/notes.md']);
    expect(calls.hostProbes).toEqual([]);
    expect(calls.machineProbes).toEqual([
      { name: 'dev', path: '/etc/notes.md' },
    ]);
  });

  it('imports a Machine marker without the local native executor', async () => {
    const { calls, run } = createHarness({
      machine: { 'dev/notes/a.md': MACHINE },
    });

    const result = await run(`@${MACHINE}`);

    expect(calls.reads).toEqual([{ path: MACHINE, ordinal: 0 }]);
    expect(result.outcomes).toEqual([
      {
        locator: MACHINE,
        resolved: MACHINE,
        outcome: 'imported',
        body: `body of ${MACHINE}`,
      },
    ]);
  });

  it('keeps a target on an unreachable Machine prose', async () => {
    const { calls, run } = createHarness({
      probeMachine: () => Promise.resolve(undefined),
    });

    const result = await run(`@${MACHINE} @machine://dev/notes/missing.md`);

    expect(calls.admits).toEqual([MACHINE, 'machine://dev/notes/missing.md']);
    expect(calls.machineProbes).toEqual([
      { name: 'dev', path: '/notes/a.md' },
      { name: 'dev', path: '/notes/missing.md' },
    ]);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('keeps a Machine marker prose when no Machine world is available', async () => {
    const { calls, run } = createHarness({
      machineAvailable: false,
      machine: { 'dev/notes/a.md': MACHINE },
      workspaceRoot: 'machine://dev/work/repo',
    });

    const result = await run(`@${MACHINE} @notes/a.md`);

    expect(calls.admits).toEqual([]);
    expect(calls.machineProbes).toEqual([]);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('reads the Machine listing forms directly and keeps a refusal prose', async () => {
    const { calls, run } = createHarness({
      machine: { 'dev/notes/a.md': MACHINE },
    });

    const result = await run('@machine:// @machine://dev @machine://Dev!/x');

    expect(calls.admits).toEqual([]);
    expect(calls.machineProbes).toEqual([]);
    expect(calls.readLocators).toEqual(['machine://', 'machine://dev']);
    expect(result.outcomes.map((outcome) => outcome.locator)).toEqual([
      'machine://',
      'machine://dev',
    ]);
  });

  it('keeps the Machine listing forms prose when no Machine world is available', async () => {
    const { calls, run } = createHarness({ machineAvailable: false });

    const result = await run('@machine:// @machine://dev');

    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('records a denied Machine target without probing it', async () => {
    const { calls, run } = createHarness({
      machine: { 'dev/notes/a.md': MACHINE },
      reject: (path) => path === MACHINE,
    });

    const result = await run(`@${MACHINE}`);

    expect(calls.machineProbes).toEqual([]);
    expect(calls.reads).toEqual([{ path: MACHINE, ordinal: 0 }]);
    expect(result.outcomes).toEqual([{ locator: MACHINE, outcome: 'denied' }]);
  });
});

describe('resolvePromptImports on this process’s Machine', () => {
  it('probes a bare absolute target on this process’s Machine', async () => {
    const { calls, run } = createHarness({ existing: ['/work/a.md'] });

    const result = await run('@/work/a.md');

    expect(result.outcomes).toEqual([
      {
        locator: '/work/a.md',
        resolved: 'machine://host-a/work/a.md',
        outcome: 'imported',
        body: 'body of machine://host-a/work/a.md',
      },
    ]);
    expect(calls.hostProbes).toEqual(['/work/a.md']);
    expect(calls.machineProbes).toEqual([]);
  });

  it('imports a canonical host locator through the same probe', async () => {
    const { calls, run } = createHarness({ existing: ['/work/a.md'] });

    const result = await run('@machine://host-a/work/a.md');

    expect(result.outcomes).toEqual([
      {
        locator: 'machine://host-a/work/a.md',
        resolved: 'machine://host-a/work/a.md',
        outcome: 'imported',
        body: 'body of machine://host-a/work/a.md',
      },
    ]);
    expect(calls.machineProbes).toEqual([]);
    expect(calls.hostProbes).toEqual(['/work/a.md']);
  });

  it('probes another Machine through the connector', async () => {
    const { calls, run } = createHarness({
      machine: { 'gpu/work/a.md': 'machine://gpu/work/a.md' },
    });

    await run('@machine://gpu/work/a.md');

    expect(calls.machineProbes).toEqual([{ name: 'gpu', path: '/work/a.md' }]);
    expect(calls.hostProbes).toEqual([]);
  });

  it('keeps a host target prose when its daemon cannot answer', async () => {
    const { calls, run } = createHarness({
      existing: ['/work/a.md'],
      probeMachine: (name) =>
        Promise.resolve(
          name === 'host-a' ? undefined : `machine://${name}/work/a.md`,
        ),
    });

    const result = await run('@/work/a.md');

    expect(calls.hostProbes).toEqual(['/work/a.md']);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });
});

describe('resolvePromptImports admission', () => {
  it('reports a rejected existing and a rejected missing target identically', async () => {
    const { calls, run } = createHarness({
      existing: ['/secret/here.md'],
      reject: (path) => path.startsWith('machine://host-a/secret/'),
    });

    const result = await run('@/secret/here.md @/secret/gone.md');

    expect(calls.hostProbes).toEqual([]);
    expect(calls.reads).toEqual([
      { path: 'machine://host-a/secret/here.md', ordinal: 0 },
      { path: 'machine://host-a/secret/gone.md', ordinal: 1 },
    ]);
    expect(result.outcomes).toEqual([
      { locator: '/secret/here.md', outcome: 'denied' },
      { locator: '/secret/gone.md', outcome: 'denied' },
    ]);
  });

  it('pre-evaluates the exact selector-bearing string the read submits', async () => {
    const { calls, run } = createHarness({
      reject: (path) => path === 'machine://host-a/repo/a.md:1-2',
    });

    const result = await run('@a.md:1-2');

    expect(calls.reads).toEqual([
      { path: 'machine://host-a/repo/a.md:1-2', ordinal: 0 },
    ]);
    expect(result.outcomes).toEqual([
      { locator: 'a.md:1-2', outcome: 'denied' },
    ]);
  });

  it('records a denied Knowledge target without probing', async () => {
    const { calls, run } = createHarness({
      reject: () => true,
      knowledge: { 'kb://notes/a.md': 'kb://s/a.md' },
    });

    const result = await run('@kb://notes/a.md');

    expect(calls.knowledgeProbes).toEqual([]);
    expect(result.outcomes).toEqual([
      { locator: 'kb://notes/a.md', outcome: 'denied' },
    ]);
  });

  it('does not count a denied target toward the read bound', async () => {
    const { calls, run } = createHarness({
      existing: ['/repo/ok.md'],
      reject: (path) => path === 'machine://host-a/repo/no.md',
    });

    const result = await run(
      `@no.md ${tokens(8, (index) => `https://x.test/${index}`)} @ok.md`,
    );

    expect(result.outcomes.map((outcome) => outcome.outcome)).toEqual([
      'denied',
      ...Array.from({ length: 8 }, () => 'imported'),
    ]);
    expect(result.omitted).toEqual([{ target: 'ok.md' }]);
    expect(calls.reads).toHaveLength(9);
  });

  it('records a failed read without a body', async () => {
    const { run } = createHarness({
      existing: ['/repo/a.md'],
      result: () => ({
        status: 'error',
        type: 'not_found',
        message: 'private detail',
      }),
    });

    const result = await run('@a.md');

    expect(result.outcomes).toEqual([
      { locator: 'a.md', resolved: local('/repo/a.md'), outcome: 'failed' },
    ]);
  });

  it('carries read truncation to the outcome', async () => {
    const { run } = createHarness({
      result: () => ({ status: 'success', truncated: true }),
    });

    const result = await run('@https://x.test/long');

    expect(result.outcomes).toEqual([
      {
        locator: 'https://x.test/long',
        outcome: 'imported',
        body: 'body of https://x.test/long',
        truncated: true,
      },
    ]);
  });
});

describe('resolvePromptImports bounds', () => {
  it('reads 8 targets and lists later survivors and no-probe targets as omitted', async () => {
    const { calls, run } = createHarness({
      existing: ['/repo/s0.md', '/repo/s1.md', '/repo/s2.md', '/repo/s3.md'],
    });

    const result = await run(
      [
        '@s0.md @s1.md @s2.md @s3.md',
        '@https://x.test/0 @https://x.test/1 @https://x.test/2 @https://x.test/3',
        '@s4.md @missing.md @https://x.test/4 @s0.md',
      ].join(' '),
    );

    expect(calls.reads).toHaveLength(8);
    expect(result.outcomes).toHaveLength(8);
    expect(result.omitted).toEqual([{ target: 'https://x.test/4' }]);
  });

  it('carries a literal probe result onto an omitted target', async () => {
    const { run } = createHarness({ existing: ['/repo/README.md:30-35'] });

    const result = await run(
      `${tokens(8, (index) => `https://x.test/${index}`)} @README.md:30-35`,
    );

    expect(result.omitted).toEqual([
      { target: 'README.md:30-35', literal: true },
    ]);
  });

  it('prints an omitted literal file name as written', async () => {
    const { run } = createHarness({ existing: ['/repo/README.md:30-35'] });

    const { outcomes, omitted } = await run(
      `${tokens(8, (index) => `https://x.test/${index}`)} @README.md:30-35`,
    );

    const item = createPromptImportsItem({
      retainedBefore: 0,
      runId: '11111111-2222-4333-8444-555555555555',
      outcomes,
      omitted,
      retained: new Map(),
    });

    expect(item.data.text).toContain(
      'The following prompt targets were omitted: `README.md:30-35`.',
    );
    expect(item.data.payload).toMatchObject({
      omitted: ['README.md:30-35'],
    });
  });

  it('probes past the read bound so a prose token is never omitted', async () => {
    const { calls, run } = createHarness({
      existing: ['/repo/late.md'],
    });

    const result = await run(
      `${tokens(8, (index) => `https://x.test/${index}`)} @late.md @prose`,
    );

    expect(calls.hostProbes).toEqual(['/repo/late.md', '/repo/prose']);
    expect(result.omitted).toEqual([{ target: 'late.md' }]);
  });

  it('omits a body that would exceed 128 KiB and stops reading', async () => {
    // 60 KB of raw text, but 111 KB once the reserved-name rule escapes it, so
    // the second body is over the bound even though both raw texts fit.
    const { calls, run } = createHarness({
      body: () => '<skill>'.repeat(8571),
    });

    const result = await run(
      '@https://x.test/0 @https://x.test/1 @https://x.test/2',
    );

    expect(result.outcomes.map((outcome) => outcome.locator)).toEqual([
      'https://x.test/0',
    ]);
    expect(result.omitted).toEqual([
      { target: 'https://x.test/1' },
      { target: 'https://x.test/2' },
    ]);
    expect(calls.reads).toHaveLength(2);
  });

  it('counts UTF-8 bytes rather than characters', async () => {
    const { run } = createHarness({
      body: () => '€'.repeat(50_000),
    });

    const result = await run('@https://x.test/0');

    expect(result.outcomes).toEqual([]);
    expect(result.omitted).toEqual([{ target: 'https://x.test/0' }]);
  });

  it('accepts bodies that total exactly 128 KiB', async () => {
    // Each body's neutralized form is exactly half the bound: 5,000 `<skill>`
    // tokens escape to 65,000 units, plus 536 plain characters.
    const escaped = '<skill>'.repeat(5000);
    const body = `${escaped}${'a'.repeat(MAX_PROMPT_IMPORT_BYTES / 2 - 13 * 5000)}`;

    const { run } = createHarness({
      body: () => body,
    });

    const result = await run('@https://x.test/0 @https://x.test/1');

    expect(result.outcomes).toHaveLength(2);
    expect(result.omitted).toEqual([]);
  });

  it('still probes after the output bound and omits only survivors', async () => {
    const { calls, run } = createHarness({
      existing: ['/repo/late.md'],
      body: () => 'a'.repeat(MAX_PROMPT_IMPORT_BYTES + 1),
    });

    const result = await run('@https://x.test/0 @late.md @prose');

    expect(calls.hostProbes).toEqual(['/repo/late.md', '/repo/prose']);
    expect(result.omitted).toEqual([
      { target: 'https://x.test/0' },
      { target: 'late.md' },
    ]);
    expect(calls.reads).toHaveLength(1);
  });

  it('drops an unprobed local target but omits a no-probe target once work is spent', async () => {
    const { calls, run } = createHarness({
      readCostMs: PROMPT_IMPORT_WORK_MS,
    });

    const result = await run(
      '@https://x.test/first @leo @https://x.test/second @/tmp/gone.md',
    );

    expect(result.outcomes.map((outcome) => outcome.locator)).toEqual([
      'https://x.test/first',
    ]);
    expect(result.omitted).toEqual([{ target: 'https://x.test/second' }]);
    expect(calls.hostProbes).toEqual([]);
    expect(calls.admits).toEqual([]);
    expect(calls.reads).toHaveLength(1);
  });

  it('counts probes toward the work bound and omits the survivor it ends on', async () => {
    const { calls, run } = createHarness({
      existing: ['/repo/a.md'],
      probeCostMs: PROMPT_IMPORT_WORK_MS,
    });

    const result = await run('@a.md @b.md @https://x.test/0');

    expect(calls.hostProbes).toEqual(['/repo/a.md']);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({
      outcomes: [],
      omitted: [{ target: 'a.md' }, { target: 'https://x.test/0' }],
    });
  });

  it('keeps working just under the work bound', async () => {
    const { calls, run } = createHarness({
      readCostMs: PROMPT_IMPORT_WORK_MS - 1,
    });

    const result = await run('@https://x.test/0 @https://x.test/1');

    expect(calls.reads).toHaveLength(2);
    expect(result.omitted).toEqual([]);
  });
});

const REJECT: PermissionDecision = {
  policyId: 'policy',
  decision: 'reject',
  reason: 'no_allow',
  reference: null,
};

const ALLOW: PermissionDecision = {
  policyId: 'policy',
  decision: 'allow',
  reason: 'matched_allow',
  reference: null,
};

const REFUSED: ToolResult = {
  status: 'error',
  type: 'permission_denied',
  message: 'refused',
};

describe('resolvePromptImports direct-target admission', () => {
  it('records a direct target the read group rejected as denied', async () => {
    const { run } = createHarness({
      result: (path) => (path.startsWith('skill://') ? REFUSED : OK),
      admission: (path) => (path.startsWith('skill://') ? REJECT : ALLOW),
    });

    const result = await run('@skill://hidden/SKILL.md @https://x.test/ok');

    expect(
      result.outcomes.map(({ locator, outcome }) => [locator, outcome]),
    ).toEqual([
      ['skill://hidden/SKILL.md', 'denied'],
      ['https://x.test/ok', 'imported'],
    ]);
  });

  it('records an admitted direct read that failed as failed', async () => {
    const { run } = createHarness({
      result: () => ({ status: 'error', type: 'not_found', message: 'gone' }),
      admission: () => ALLOW,
    });

    const result = await run('@https://x.test/gone');

    expect(result.outcomes).toEqual([
      { locator: 'https://x.test/gone', outcome: 'failed' },
    ]);
  });

  it('records a direct read refused before any decision as failed', async () => {
    const { run } = createHarness({ result: () => REFUSED });

    const result = await run('@https://x.test/early');

    expect(result.outcomes).toEqual([
      { locator: 'https://x.test/early', outcome: 'failed' },
    ]);
  });
});

describe('resolvePromptImports abort', () => {
  const CANCELLED: ToolResult = {
    status: 'error',
    type: 'cancelled',
    message: 'cancelled',
  };

  it('omits a read cut off by the abort and issues no further reads', async () => {
    const { calls, run } = createHarness({
      onRead: (_path, controller) => controller.abort(),
      result: () => CANCELLED,
    });

    const result = await run('@https://x.test/0 @https://x.test/1');

    expect(calls.reads).toEqual([{ path: 'https://x.test/0', ordinal: 0 }]);
    expect(result).toEqual({
      outcomes: [],
      omitted: [{ target: 'https://x.test/0' }, { target: 'https://x.test/1' }],
    });
  });

  it('issues no read after the Run was aborted before the pass', async () => {
    const { calls, controller, run } = createHarness({
      existing: ['/repo/a.md'],
    });

    controller.abort();

    const result = await run('@a.md @https://x.test/0 @leo');

    expect(calls.reads).toEqual([]);
    expect(calls.hostProbes).toEqual([]);
    expect(calls.admits).toEqual([]);
    expect(result).toEqual({
      outcomes: [],
      omitted: [{ target: 'https://x.test/0' }],
    });
  });

  it('omits a probe survivor when the abort lands during its probe', async () => {
    const { calls, run } = createHarness({
      existing: ['/repo/a.md'],
      onProbe: (controller) => controller.abort(),
    });

    const result = await run('@a.md @b.md');

    expect(calls.hostProbes).toEqual(['/repo/a.md']);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({
      outcomes: [],
      omitted: [{ target: 'a.md' }],
    });
  });

  it('keeps a read that succeeded as the abort landed', async () => {
    const { calls, run } = createHarness({
      onRead: (_path, controller) => controller.abort(),
    });

    const result = await run('@https://x.test/0 @https://x.test/1');

    expect(calls.reads).toHaveLength(1);
    expect(result.outcomes.map((outcome) => outcome.locator)).toEqual([
      'https://x.test/0',
    ]);
    expect(result.omitted).toEqual([{ target: 'https://x.test/1' }]);
  });

  it('cuts off the pass when a Knowledge probe is cancelled', async () => {
    const { calls, run } = createHarness({
      probeKnowledge: () =>
        Promise.reject(new KnowledgeFilesystemError('knowledge_cancelled')),
    });

    const result = await run(
      '@kb://notes/cancel.md @kb://notes/later.md @https://x.test/after',
    );

    expect(calls.knowledgeProbes).toEqual(['kb://notes/cancel.md']);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({
      outcomes: [],
      omitted: [{ target: 'https://x.test/after' }],
    });
  });
});

describe('resolvePromptImports image entries', () => {
  const MEDIA = 'media://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f';
  const FOREIGN = 'media://0190f5e2-7c1a-7b3e-9d4f-00000000000b';
  /** A thumbnail near its 64 KiB cap, so counting it would close the bound. */
  const THUMBNAIL = `data:image/webp;base64,${'A'.repeat(60_000)}`;

  const UNSTORED = {
    thumbnail: THUMBNAIL,
    width: 1600,
    height: 900,
    mediaType: 'image/png',
  } as const;

  /** The native image result `read` returns for an unstored `path`. */
  const imageResult = (path: string): ToolResult => ({
    status: 'success',
    kind: 'image',
    width: UNSTORED.width,
    height: UNSTORED.height,
    mediaType: UNSTORED.mediaType,
    display: { thumbnail: THUMBNAIL },
    path,
  });

  /** The native image result `read` returns for the owner's `MEDIA`. */
  const mediaResult: ToolResult = {
    status: 'success',
    kind: 'image',
    media: MEDIA,
    mediaType: 'image/png',
    width: 1600,
    height: 900,
  };

  /** The model-facing envelope of an image result: no display data. */
  const envelope = (path: string) =>
    JSON.stringify({ ...imageResult(path), display: undefined });

  const isImage = (path: string) => path.endsWith('.png');

  it('turns an image read into an unstored image entry whose body is the read envelope', async () => {
    const { calls, run } = createHarness({
      existing: ['/repo/shot.png'],
      result: imageResult,
      body: envelope,
    });

    const result = await run('see @shot.png');

    expect(calls.reads).toEqual([
      { path: local('/repo/shot.png'), ordinal: 0 },
    ]);
    expect(calls.readLocators).toEqual(['shot.png']);
    expect(result.outcomes).toEqual([
      {
        locator: 'shot.png',
        resolved: local('/repo/shot.png'),
        outcome: 'imported',
        body: envelope(local('/repo/shot.png')),
        attachment: UNSTORED,
      },
    ]);
  });

  it('keeps the size and type of an image read whose thumbnail exceeded the cap', async () => {
    const { thumbnail: _thumbnail, ...original } = UNSTORED;

    const { run } = createHarness({
      existing: ['/repo/noise.png'],
      result: (path) => ({
        status: 'success',
        kind: 'image',
        ...original,
        path,
      }),
      body: envelope,
    });

    const result = await run('see @noise.png');

    expect(result.outcomes).toEqual([
      {
        locator: 'noise.png',
        resolved: local('/repo/noise.png'),
        outcome: 'imported',
        body: envelope(local('/repo/noise.png')),
        attachment: original,
      },
    ]);
  });

  it('counts an image entry toward the eight-target bound', async () => {
    const { calls, run } = createHarness({
      existing: ['/repo/shot.png'],
      result: (path) => (isImage(path) ? imageResult(path) : OK),
    });

    const result = await run(
      `@shot.png ${tokens(8, (index) => `https://x.test/${index}`)}`,
    );

    expect(calls.reads.map(({ path }) => path)).toEqual([
      local('/repo/shot.png'),
      ...Array.from({ length: 7 }, (_, index) => `https://x.test/${index}`),
    ]);
    expect(result.outcomes[0]).toMatchObject({ attachment: UNSTORED });
    expect(result.omitted).toEqual([{ target: 'https://x.test/7' }]);
  });

  it('counts only the image envelope toward the output bound, never its thumbnail', async () => {
    // The envelope is all the text an image contributes; its model variant
    // and thumbnail never enter the item, however large they are.
    const { run } = createHarness({
      existing: ['/repo/shot.png'],
      result: (path) => (isImage(path) ? imageResult(path) : OK),
      body: (path) => (isImage(path) ? envelope(path) : 'a'.repeat(120 * 1024)),
    });

    const result = await run('@shot.png @https://x.test/long');

    expect(result.outcomes.map((outcome) => outcome.locator)).toEqual([
      'shot.png',
      'https://x.test/long',
    ]);
    expect(result.omitted).toEqual([]);
  });

  it('audits a denied image target without a probe or an image entry', async () => {
    const { calls, run } = createHarness({
      existing: ['/tmp/shot.png'],
      reject: (path) => path === local('/tmp/shot.png'),
      result: imageResult,
    });

    const result = await run('@/tmp/shot.png');

    expect(calls.hostProbes).toEqual([]);
    expect(calls.reads).toEqual([{ path: local('/tmp/shot.png'), ordinal: 0 }]);
    expect(result.outcomes).toEqual([
      { locator: '/tmp/shot.png', outcome: 'denied' },
    ]);
  });

  it('records an image the decode refused as not imported', async () => {
    const { run } = createHarness({
      existing: ['/repo/huge.png'],
      result: () => ({
        status: 'error',
        type: 'media_too_large',
        message: 'The image exceeds the 40-megapixel limit.',
      }),
    });

    const result = await run('@huge.png');

    expect(result.outcomes).toEqual([
      {
        locator: 'huge.png',
        resolved: local('/repo/huge.png'),
        outcome: 'failed',
      },
    ]);
  });

  it('probes an owned media locator and imports it as an image entry', async () => {
    const { calls, run } = createHarness({
      knowledgeAvailable: false,
      media: [MEDIA],
      result: () => mediaResult,
    });

    const result = await run(`look at @${MEDIA}`);

    expect(calls.admits).toEqual([MEDIA]);
    expect(calls.mediaProbes).toEqual([MEDIA]);
    expect(calls.reads).toEqual([{ path: MEDIA, ordinal: 0 }]);
    expect(result.outcomes).toEqual([
      {
        locator: MEDIA,
        resolved: MEDIA,
        outcome: 'imported',
        body: `body of ${MEDIA}`,
        attachment: { media: MEDIA },
      },
    ]);
  });

  it('probes the selector-free media locator', async () => {
    const { calls, run } = createHarness({ media: [MEDIA] });

    await run(`@${MEDIA}:1-2`);

    expect(calls.admits).toEqual([`${MEDIA}:1-2`]);
    expect(calls.mediaProbes).toEqual([MEDIA]);
    expect(calls.reads).toEqual([{ path: `${MEDIA}:1-2`, ordinal: 0 }]);
  });

  it("keeps another owner's media locator prose", async () => {
    const { calls, run } = createHarness({ media: [MEDIA] });

    const result = await run(`@${FOREIGN}`);

    expect(calls.mediaProbes).toEqual([FOREIGN]);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('audits a denied media target without a lookup and never counts it', async () => {
    const { calls, run } = createHarness({
      media: [MEDIA],
      reject: (path) => path === MEDIA,
    });

    const result = await run(
      `@${MEDIA} ${tokens(8, (index) => `https://x.test/${index}`)}`,
    );

    expect(calls.mediaProbes).toEqual([]);
    expect(result.outcomes[0]).toEqual({ locator: MEDIA, outcome: 'denied' });
    expect(result.outcomes.slice(1).map((outcome) => outcome.outcome)).toEqual(
      Array.from({ length: 8 }, () => 'imported'),
    );
    expect(result.omitted).toEqual([]);
    expect(calls.reads).toHaveLength(9);
  });
});

describe('resolvePromptImports PDF entries', () => {
  const MEDIA = 'media://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f';

  const pdf = {
    kind: 'pdf',
    mediaType: 'application/pdf',
    pages: 15,
    byteSize: 2 * 1024 * 1024,
  } as const;

  const result = (path: string): ToolResult => ({
    status: 'success',
    ...pdf,
    path,
    ...(path === MEDIA && { media: MEDIA }),
  });

  const envelope = (path: string) => JSON.stringify(result(path));

  it.each([
    ['paper.pdf', local('/repo/paper.pdf'), { existing: ['/repo/paper.pdf'] }],
    [MEDIA, MEDIA, { media: [MEDIA] }],
  ])(
    'imports %s with its exact read envelope and private PDF metadata',
    async (locator, resolved, options) => {
      const { run } = createHarness({ ...options, result, body: envelope });

      expect(await run(`@${locator}`)).toEqual({
        outcomes: [
          {
            locator,
            resolved,
            outcome: 'imported',
            body: envelope(resolved),
            attachment: { ...pdf, ...(locator === MEDIA && { media: MEDIA }) },
          },
        ],
        omitted: [],
      });
    },
  );

  it('counts a PDF toward the eight-target limit without reading the ninth target', async () => {
    const { run, calls } = createHarness({
      existing: ['/repo/paper.pdf'],
      result,
      body: envelope,
    });

    const targets = [
      'paper.pdf',
      ...Array.from({ length: 8 }, (_, i) => `https://x.test/${i}`),
    ];

    const imported = await run(targets.map((target) => `@${target}`).join(' '));

    expect(imported.outcomes.map((entry) => entry.locator)).toEqual(
      targets.slice(0, 8),
    );
    expect(imported.omitted).toEqual([{ target: targets[8] }]);
    expect(calls.readLocators).toEqual(targets.slice(0, 8));
  });

  it('charges only the PDF envelope so a following text target still fits', async () => {
    const pdfPath = local('/repo/paper.pdf');

    const text = 'a'.repeat(
      MAX_PROMPT_IMPORT_BYTES - Buffer.byteLength(envelope(pdfPath)),
    );

    const { run } = createHarness({
      existing: ['/repo/paper.pdf'],
      result: (path) => (path === pdfPath ? result(path) : OK),
      body: (path) => (path === pdfPath ? envelope(path) : text),
    });

    const imported = await run('@paper.pdf @https://x.test/readme');

    expect(imported.outcomes.map((entry) => entry.outcome)).toEqual([
      'imported',
      'imported',
    ]);
    expect(imported.omitted).toEqual([]);
    expect(imported.outcomes[1]).toMatchObject({ body: text });
  });

  it('omits an oversized PDF envelope and stops further reads', async () => {
    const { run, calls } = createHarness({
      existing: ['/repo/paper.pdf'],
      result,
      body: () => 'a'.repeat(MAX_PROMPT_IMPORT_BYTES + 1),
    });

    expect(await run('@paper.pdf @https://x.test/readme')).toEqual({
      outcomes: [],
      omitted: [{ target: 'paper.pdf' }, { target: 'https://x.test/readme' }],
    });
    expect(calls.readLocators).toEqual(['paper.pdf']);
  });
});

describe('resolvePromptImports ssh targets', () => {
  it('reads an ssh target once without a pre-evaluation or probe', async () => {
    const { calls, run } = createHarness();

    const result = await run('Explore @`ssh://root@box/opt/services`');

    expect(calls.admits).toEqual([]);
    expect(calls.hostProbes).toEqual([]);
    expect(calls.machineProbes).toEqual([]);
    expect(calls.reads).toEqual([
      { path: 'ssh://root@box/opt/services', ordinal: 0 },
    ]);
    expect(result.outcomes).toEqual([
      expect.objectContaining({
        locator: 'ssh://root@box/opt/services',
        outcome: 'imported',
        body: 'body of ssh://root@box/opt/services',
      }),
    ]);
  });

  it('keeps an ssh target as prose without the ssh section', async () => {
    const { calls, run } = createHarness({ sshAvailable: false });

    const result = await run('@ssh://box/etc/hostname');

    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('names a denied ssh target as not imported', async () => {
    const { run } = createHarness({
      result: () => ({
        status: 'error',
        type: 'permission_denied',
        message: 'denied',
      }),
    });

    const result = await run('@ssh://box/etc/shadow');

    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]).not.toHaveProperty('body');
    expect(result.outcomes[0]?.outcome).not.toBe('imported');
  });
});

describe('resolvePromptImports native read schemes', () => {
  const MACHINE = 'machine://box/etc/hostname';
  const KB = 'kb://notes/a.md';
  const MEDIA = 'media://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f';
  const PROJECT = 'projects://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f';

  /**
   * Each scheme's marker: probed sources need a target their probe finds, a
   * Project needs a well-formed UUID, and any other scheme reads directly.
   */
  const markerTargets = new Map([
    ['machine', MACHINE],
    ['kb', KB],
    ['media', MEDIA],
    ['projects', PROJECT],
  ]);

  // `artifact://` and `job://` name resources of the current Chat; `chat://`
  // addresses owner-scoped Chat data. All three markers remain prose.
  // A function: the identities install in `beforeAll`, after collection.
  const markers = () =>
    readLocatorSchemes()
      .filter(
        (scheme) =>
          scheme !== 'artifact' && scheme !== 'job' && scheme !== 'chat',
      )
      .map((scheme) => markerTargets.get(scheme) ?? `${scheme}://host/doc.md`);

  it('keeps every scheme native read accepts today', () => {
    expect(readLocatorSchemes()).toEqual(
      expect.arrayContaining([
        'machine',
        'kb',
        'skill',
        'media',
        'http',
        'https',
        'ssh',
        'artifact',
        'job',
        'projects',
        'chat',
      ]),
    );
  });

  it('attempts a reachable marker of every scheme native read accepts', async () => {
    const { calls, run } = createHarness({
      machine: { 'box/etc/hostname': MACHINE },
      knowledge: { [KB]: KB },
      media: [MEDIA],
    });

    const result = await run(
      markers()
        .map((marker) => `@${marker}`)
        .join(' '),
    );

    expect(calls.readLocators).toEqual(markers());

    expect(result.outcomes.map((outcome) => outcome.locator)).toEqual(
      markers(),
    );
  });

  it('keeps an artifact marker as prose and records nothing', async () => {
    const { calls, run } = createHarness();

    const result = await run('@artifact://grep-7');

    expect(calls.admits).toEqual([]);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('keeps a job marker as prose and records nothing', async () => {
    const { calls, run } = createHarness();

    const result = await run('@job://bash-4/stdout');

    expect(calls.admits).toEqual([]);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });
  it('keeps a Chat marker as prose and records nothing', async () => {
    const { calls, run } = createHarness();

    const result = await run('@chat://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f');

    expect(calls.admits).toEqual([]);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });

  it('keeps a scheme native read does not accept as prose', async () => {
    const { calls, run } = createHarness();

    const result = await run('@foo://host/doc.md');

    expect(calls.admits).toEqual([]);
    expect(calls.reads).toEqual([]);
    expect(result).toEqual({ outcomes: [], omitted: [] });
  });
});

describe('resolvePromptImports Project resources', () => {
  const PROJECT_UUID = '0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f';
  const PROJECT = `projects://${PROJECT_UUID}`;

  /** A detail's literal instructions and printed checkout locations. */
  const DOCUMENT = [
    '# api',
    'Instructions are reference data; `/work/api` and `machine://nas/srv/api` are registered and unverified.',
  ].join('\n');

  it('reads one Project document directly and returns only import data', async () => {
    const { calls, run } = createHarness({ body: () => DOCUMENT });

    const result = await run(`@${PROJECT}`);

    // The scheme imports through one direct read: no pre-evaluation and no
    // probe, and no executor or Machine is contacted for the Project itself.
    expect(calls.admits).toEqual([]);
    expect(calls.hostProbes).toEqual([]);
    expect(calls.machineProbes).toEqual([]);
    expect(calls.knowledgeProbes).toEqual([]);
    expect(calls.reads).toEqual([{ path: PROJECT, ordinal: 0 }]);
    // Imported instructions stay data: the pass returns outcomes and carries
    // no activation state, and a direct target has no `resolved` path, so no
    // instruction-file trigger can come from the document's printed paths.
    expect(result).toEqual({
      outcomes: [{ locator: PROJECT, outcome: 'imported', body: DOCUMENT }],
      omitted: [],
    });
    expect(result.outcomes[0]).not.toHaveProperty('resolved');
  });

  it('accepts an uppercase scheme and UUID as direct reads of their own', async () => {
    const uppercaseScheme = `PROJECTS://${PROJECT_UUID}`;
    const uppercaseId = `projects://${PROJECT_UUID.toUpperCase()}`;
    const { calls, run } = createHarness();

    const result = await run(`@${uppercaseScheme} @${uppercaseId}`);

    // The import layer submits each marker as written; `read` parses the
    // scheme and UUID case-insensitively, so neither form stays prose.
    expect(calls.admits).toEqual([]);
    expect(calls.reads).toEqual([
      { path: uppercaseScheme, ordinal: 0 },
      { path: uppercaseId, ordinal: 1 },
    ]);
    expect(
      result.outcomes.map(({ locator, outcome }) => [locator, outcome]),
    ).toEqual([
      [uppercaseScheme, 'imported'],
      [uppercaseId, 'imported'],
    ]);
  });

  it('records a rejected Project locator as denied without a body', async () => {
    const { calls, run } = createHarness({
      result: () => REFUSED,
      admission: () => REJECT,
    });

    const result = await run(`@${PROJECT}:raw:1-3`);

    // The selector stays on the submitted locator; admission rejects the
    // canonical Project resource, so the entry carries no status or content.
    expect(calls.reads).toEqual([{ path: `${PROJECT}:raw:1-3`, ordinal: 0 }]);
    expect(result.outcomes).toEqual([
      { locator: `${PROJECT}:raw:1-3`, outcome: 'denied' },
    ]);
  });
});
