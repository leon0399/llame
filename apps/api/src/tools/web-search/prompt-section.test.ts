import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  createToolPromptRenderer,
  renderSystemPromptTemplate,
} from '../../instance-config/prompt-loader';
import type { WebSearchConfig } from '../../instance-config/web-search-config';
import { resolvePromptSections } from '../../prompts/prompt-section';

// The golden files were recorded before the loader stopped special-casing
// `webSearch`; they are never regenerated.
const golden = (name: string) =>
  readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

const CONFIG: WebSearchConfig = {
  engines: [
    { id: 'brave', type: 'brave', key: 'k', timeoutSeconds: 60 },
    {
      id: 'ds',
      type: 'deepseek',
      key: 'k',
      timeoutSeconds: 60,
      description: 'General web sources.',
    },
    { id: 'exa', type: 'exa', key: 'k', timeoutSeconds: 60 },
    { id: 'exam', type: 'exa-mcp', key: undefined, timeoutSeconds: 60 },
    { id: 'par', type: 'parallel', key: 'k', mode: 'fast', timeoutSeconds: 60 },
    { id: 'parm', type: 'parallel-mcp', timeoutSeconds: 60 },
    { id: 'pplx', type: 'perplexity', key: 'k', timeoutSeconds: 60 },
    {
      id: 'sx',
      type: 'searxng',
      baseUrl: 'https://s.example',
      timeoutSeconds: 60,
    },
    { id: 'ddg', type: 'duckduckgo', timeoutSeconds: 60 },
    {
      id: 'ya',
      type: 'yandex',
      key: 'k',
      searchType: 'ru',
      folderId: undefined,
      timeoutSeconds: 60,
      description: 'Russian <engines>web</engines> sources',
    },
    {
      id: 'host',
      type: 'model-hosted',
      model: 'm',
      wire: 'openai-responses',
      timeoutSeconds: 60,
    },
    { id: 'mix', type: 'aggregate', engines: ['brave', 'exa', 'host'] },
  ],
  chain: ['mix', 'ds'],
};

const TEMPLATE =
  'Base {{model.id}}.{{#if webSearch}}\n\nSearch engines:\n{{#each webSearch.engines}}- {{id}} [{{type}}] {{kind}}; {{position}}; {{recency}}; {{queryLimit}}{{#if objective}}; {{objective}}{{/if}}{{#if description}}; {{description}}{{/if}}\n{{/each}}{{/if}}';

const ANCHOR = { systemTime: '2026-01-02 03:04+00:00', systemTimezone: 'UTC' };
const MODEL = { id: 'model-1' };

const systemPrompt = (
  config: WebSearchConfig | undefined,
  admittedToolIds: ReadonlyArray<string>,
) =>
  renderSystemPromptTemplate({
    template: TEMPLATE,
    model: MODEL,
    anchor: ANCHOR,
    sections: resolvePromptSections({ webSearch: config }),
    admittedToolIds,
  }).text;

describe('the web search prompt section', () => {
  it('renders the recorded system prompt bytes while web_search is admitted', () => {
    expect(systemPrompt(CONFIG, ['web_search'])).toBe(
      golden('web-search-system-prompt.golden.txt'),
    );
  });

  it('renders the recorded web_search description bytes', () => {
    const description = createToolPromptRenderer({
      configPath: '/x/stead.config.jsonc',
      sections: resolvePromptSections({ webSearch: CONFIG }),
    }).render({
      toolId: 'web_search',
      model: MODEL,
      anchor: ANCHOR,
      admittedToolIds: ['web_search', 'read'],
    }).text;

    expect(description).toBe(golden('web-search-description.golden.txt'));
  });

  it('keeps an engine id exactly as configured, surrounding spaces included', () => {
    const spaced: WebSearchConfig = {
      engines: [
        {
          id: ' brave ',
          type: 'brave',
          key: 'k',
          timeoutSeconds: 60,
          description: ' Spaced. ',
        },
      ],
      chain: [' brave '],
    };

    expect(systemPrompt(spaced, ['web_search'])).toContain('-  brave  [brave]');
    expect(systemPrompt(spaced, ['web_search'])).toContain('; Spaced.\n');
  });

  it('renders no region while web_search is not admitted', () => {
    expect(systemPrompt(CONFIG, ['read'])).toBe('Base model-1.');
  });

  it('renders no region without a web search configuration', () => {
    expect(resolvePromptSections({})).toStrictEqual([]);
    expect(systemPrompt(undefined, ['web_search'])).toBe('Base model-1.');
  });
});
