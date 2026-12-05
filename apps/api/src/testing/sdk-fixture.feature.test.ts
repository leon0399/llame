import { beforeEach, describe, expect, it, vi } from 'vitest';

// The setup file installs the built-ins into the shared module graph, and a
// second install in one graph is refused, so this test loads fresh modules.
async function installWithBuiltIns() {
  vi.resetModules();

  const [{ BUILT_IN_FEATURES }, { zzsdkFeature }, { installFeatures }] =
    await Promise.all([
      import('../features.js'),
      import('./sdk-fixture.feature.js'),
      import('../features/registry.js'),
    ]);

  installFeatures([...BUILT_IN_FEATURES, zzsdkFeature]);

  const [{ registeredTools }, { readerByScheme }, { resolvePromptSections }] =
    await Promise.all([
      import('../tools/registry.js'),
      import('../tools/locator-reader.js'),
      import('../prompts/prompt-section.js'),
    ]);

  return { registeredTools, readerByScheme, resolvePromptSections };
}

describe('the sdk fixture feature', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('registers beside the built-ins, which keep their order', async () => {
    const { registeredTools, readerByScheme, resolvePromptSections } =
      await installWithBuiltIns();

    const toolIds = registeredTools().map((tool) => tool.id);

    expect(toolIds.filter((id) => id === 'zzsdk_echo')).toEqual(['zzsdk_echo']);
    expect(toolIds.at(-1)).toBe('zzsdk_echo');
    expect(readerByScheme().get('zzsdk')?.identity.schemes).toEqual(['zzsdk']);
    expect(
      resolvePromptSections({}).map(({ section }) => section.key),
    ).toContain('zzsdk');
  });
});
