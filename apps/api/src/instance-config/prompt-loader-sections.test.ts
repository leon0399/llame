import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PromptSection } from '../prompts/prompt-section';
import { PROMPT_CONTEXT_PATHS } from './prompt-loader';

// The setup file installs the built-ins, so each test installs its own
// features into a fresh module graph and loads the loader from that graph.
async function fresh(sections: ReadonlyArray<PromptSection>) {
  vi.resetModules();

  const [point, feature, registry, promptSection, promptLoader] =
    await Promise.all([
      import('../features/extension-point.js'),
      import('../features/feature.js'),
      import('../features/registry.js'),
      import('../prompts/prompt-section.js'),
      import('./prompt-loader.js'),
    ]);

  registry.installFeatures([
    feature.defineFeature({
      id: 'test',
      contributes: sections.map((section) =>
        point.contribute(promptSection.PROMPT_SECTION_POINT, section),
      ),
    }),
  ]);

  return { promptSection, promptLoader };
}

const TEST_ANCHOR = {
  systemTime: '2026-08-19 16:36+02:00',
  systemTimezone: 'Europe/Madrid',
};

/** A section that names one tool, with two collections' worth of vocabulary. */
const lookupSection = (
  overrides: Partial<PromptSection> = {},
): PromptSection => ({
  key: 'lookup',
  eligibleWhen: 'lookup_tool',
  itemFields: { rows: new Set(['id', 'label']) },
  data: () => ({ rows: [{ id: 'one', label: 'First' }, { id: 'two' }] }),
  ...overrides,
});

let configPath: string;
let defaultPromptPath: string;

beforeEach(() => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'stead-prompt-sections-'));

  configPath = path.join(tmpDir, 'config', 'stead.config.json');
  defaultPromptPath = path.join(tmpDir, 'packaged', 'chat-default.md');
  mkdirSync(path.dirname(configPath), { recursive: true });
  mkdirSync(path.dirname(defaultPromptPath), { recursive: true });
});

afterEach(() => {
  vi.resetModules();
});

async function render(
  sections: ReadonlyArray<PromptSection>,
  template: string,
  admittedToolIds: ReadonlyArray<string>,
): Promise<string> {
  const { promptSection, promptLoader } = await fresh(sections);

  writeFileSync(defaultPromptPath, template);

  const { systemPromptTemplate } = promptLoader
    .createModelPromptLoader({ configPath, defaultPromptPath })
    .resolve({ id: 'm' });

  return promptLoader.renderSystemPromptTemplate({
    template: systemPromptTemplate,
    model: { id: 'm' },
    anchor: TEST_ANCHOR,
    sections: promptSection.resolvePromptSections({}),
    admittedToolIds,
  }).text;
}

async function resolveTemplate(
  sections: ReadonlyArray<PromptSection>,
  template: string,
): Promise<void> {
  const { promptLoader } = await fresh(sections);

  writeFileSync(defaultPromptPath, template);
  promptLoader
    .createModelPromptLoader({ configPath, defaultPromptPath })
    .resolve({ id: 'm' });
}

const ROWS_TEMPLATE =
  'base{{#if lookup}}:{{#each lookup.rows}}[{{id}}{{#if label}}={{label}}{{/if}}]{{/each}}{{/if}}';

describe('contributed prompt sections in the loader', () => {
  it('lets a template reference a contributed key and its collection', async () => {
    await expect(
      resolveTemplate([lookupSection()], ROWS_TEMPLATE),
    ).resolves.toBeUndefined();
  });

  it('rejects a root key that no core path and no installed feature declares', async () => {
    await expect(
      resolveTemplate([lookupSection()], 'base{{#if unknown}}x{{/if}}'),
    ).rejects.toThrow(/\{\{unknown\}\}/);
  });

  it('rejects an undeclared contributed item field, naming the construct', async () => {
    await expect(
      resolveTemplate(
        [lookupSection()],
        'base{{#each lookup.rows}}{{secret}}{{/each}}',
      ),
    ).rejects.toThrow(/\{\{secret\}\}/);
  });

  it('rejects a collection emitted as a value and an unknown collection', async () => {
    await expect(
      resolveTemplate([lookupSection()], 'base{{lookup.rows}}'),
    ).rejects.toThrow(/unsupported prompt construct/);
    await expect(
      resolveTemplate(
        [lookupSection()],
        'base{{#each lookup.other}}x{{/each}}',
      ),
    ).rejects.toThrow(/unsupported prompt construct/);
  });

  it('renders a section while its tool is admitted', async () => {
    await expect(
      render([lookupSection()], ROWS_TEMPLATE, ['lookup_tool']),
    ).resolves.toBe('base:[one=First][two]');
  });

  it('leaves a section out while its tool is not admitted', async () => {
    await expect(
      render([lookupSection()], ROWS_TEMPLATE, ['other_tool']),
    ).resolves.toBe('base');
    await expect(render([lookupSection()], ROWS_TEMPLATE, [])).resolves.toBe(
      'base',
    );
  });

  it('renders a section that names no tool for every attempt', async () => {
    const section = lookupSection({ eligibleWhen: undefined });

    await expect(render([section], ROWS_TEMPLATE, [])).resolves.toBe(
      'base:[one=First][two]',
    );
  });

  it('projects only the declared item fields, verbatim', async () => {
    const section = lookupSection({
      data: () => ({
        rows: [{ id: '&lt;x&gt;', label: 'L', secret: 'hidden' }],
      }),
    });

    await expect(
      render([section], ROWS_TEMPLATE, ['lookup_tool']),
    ).resolves.toBe('base:[&lt;x&gt;=L]');
  });

  it('rejects a template whose only content is one contributed section', async () => {
    await expect(
      resolveTemplate(
        [lookupSection()],
        '{{#if lookup}}only the section{{/if}}',
      ),
    ).rejects.toThrow(/rendered prompt is empty/);
  });

  it('accepts a contributed section beside other content, with its tool gated', async () => {
    await expect(
      resolveTemplate(
        [lookupSection()],
        'base{{#if lookup}}|rows{{/if}}{{#if tools.lookup_tool}}|tool{{/if}}',
      ),
    ).resolves.toBeUndefined();
  });

  it('probes a section that names no tool', async () => {
    await expect(
      resolveTemplate(
        [lookupSection({ eligibleWhen: undefined })],
        '{{#if lookup}}only the section{{/if}}',
      ),
    ).rejects.toThrow(/rendered prompt is empty/);
  });

  it('rejects a reference to a key when no feature contributes it', async () => {
    await expect(
      resolveTemplate([], 'base{{#if lookup}}x{{/if}}'),
    ).rejects.toThrow(/\{\{lookup\}\}/);
  });

  it('rejects webSearch when no installed feature declares it', async () => {
    // The loader declares no `webSearch` of its own: the web search feature
    // does, so a process without it knows no such key.
    await expect(
      resolveTemplate(
        [],
        'base{{#if webSearch}}{{#each webSearch.engines}}{{id}}{{/each}}{{/if}}',
      ),
    ).rejects.toThrow(/\{\{webSearch\}\}/);
  });

  it('keeps every core root out of the contributable keys', async () => {
    const { promptSection } = await fresh([]);

    const coreRoots = PROMPT_CONTEXT_PATHS.map((contextPath) =>
      contextPath.slice(0, contextPath.indexOf('.')),
    );

    for (const root of [...coreRoots, 'tools']) {
      expect(promptSection.RESERVED_PROMPT_ROOT_KEYS).toContain(root);
    }
  });
});
