import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

// Every process the API's package scripts start reaches the tool registry
// through the config loader or a Nest module, and the registry throws until
// the built-in features are installed. A script entry that loads either must
// install them first; the Vitest setup only covers tests.

const API_ROOT = path.resolve(__dirname, '..');

const LOADS_REGISTRY =
  /loadInstanceConfig|NestFactory|createModelPromptLoader/u;

function scriptEntryFiles(): ReadonlyArray<string> {
  const manifest = z
    .object({ scripts: z.record(z.string(), z.string()) })
    .parse(
      JSON.parse(readFileSync(path.join(API_ROOT, 'package.json'), 'utf8')),
    );

  const entries = new Set<string>();

  for (const command of Object.values(manifest.scripts)) {
    for (const match of command.matchAll(
      /(?:tsx|node)\s+((?:src|evals|dist)\/[\w./-]+?)(?:\.js|\.ts)?(?=\s|$)/gu,
    )) {
      const relative = match[1].replace(/^dist\//u, 'src/');
      entries.add(`${relative}.ts`);
    }
  }

  return [...entries].sort();
}

describe('process entry points', () => {
  const entries = scriptEntryFiles();

  it('finds the package script entries', () => {
    expect(entries).toContain('src/main.ts');
    expect(entries).toContain('evals/compaction/run.ts');
  });

  it.each(entries)(
    '%s installs the built-in features if it loads the registry',
    (entry) => {
      const source = readFileSync(path.join(API_ROOT, entry), 'utf8');

      if (!LOADS_REGISTRY.test(source)) return;

      expect(source).toMatch(/installFeatures\(BUILT_IN_FEATURES\)/u);
    },
  );
});
