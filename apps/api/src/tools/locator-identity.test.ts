import { describe, expect, it, vi } from 'vitest';

import { parsePathScheme } from '@workspace/native-file-tools';

import {
  indexLocatorIdentities,
  locatorIdentities,
  locatorIdentityOf,
} from './locator-identity';
import { type LocatorIdentity } from './locator-spelling';

const UUID = '0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f';

/** Submitted spellings per scheme, each with a selector variant. */
const SAMPLES = {
  machine: ['machine://host-a/repo/a.md', 'machine://host-a/repo/a.md:5-10'],
  kb: ['kb://notes/a.md', 'kb://notes/a.md:3-5', 'kb://Notes/a%20b.md:2'],
  skill: ['skill://pdf/SKILL.md', 'skill://pdf/SKILL.md:1-5', 'skill://'],
  media: [`media://${UUID}`, `media://${UUID}:1-2`],
  job: ['job://j1', 'job://j1:5-10'],
  projects: [`projects://${UUID}`, `projects://${UUID}:5-10`, 'projects://'],
  artifact: ['artifact://grep-1', 'artifact://bash-2/stdout:5-10'],
  chat: [`chat://${UUID}/1`, `chat://${UUID}/1:m5+2`],
  ssh: ['ssh://Box/etc/hostname', 'ssh://Box/etc/hostname:5-10'],
  http: ['http://example.com/a.md', 'http://example.com/a.md:5-10'],
  https: [
    'https://example.com/a.md:5-10',
    'https://example.com/%31:5-10',
    'https://example.com/a.md#frag',
  ],
} satisfies Record<string, ReadonlyArray<string>>;

/**
 * These grammars keep the scheme and host as written in `resource`, so only
 * the spelling of the rest collapses. Pinned by the locator conformance suite.
 */
const KEEPS_SCHEME_CASE = new Set(['media', 'artifact', 'ssh']);

function swapCase(value: string): string {
  const scheme = parsePathScheme(value)?.scheme ?? '';

  return `${scheme.toUpperCase()}${value.slice(scheme.length)}`;
}

describe('locator identities', () => {
  it('samples every registered scheme', () => {
    const registered = locatorIdentities().flatMap(
      (identity) => identity.schemes,
    );

    expect(new Set(Object.keys(SAMPLES))).toEqual(new Set(registered));
  });

  describe.each(Object.entries(SAMPLES))('%s', (scheme, values) => {
    it.each(values)('resource of %s is selector-free and stable', (value) => {
      const identity = locatorIdentityOf(scheme);
      const parsed = identity?.parse(value);

      expect(parsed).toBeDefined();
      const resource = parsed?.resource ?? '';
      const again = identity?.parse(resource);

      expect(again?.resource).toBe(resource);
      expect(again?.selector).toBeUndefined();
      expect(again?.selectorAt).toBeUndefined();
    });

    it.each(values)('case variants of %s collapse', (value) => {
      const identity = locatorIdentityOf(scheme);
      const lower = identity?.parse(value)?.resource;
      const upper = identity?.parse(swapCase(value))?.resource;

      if (KEEPS_SCHEME_CASE.has(scheme))
        expect(upper?.toLowerCase()).toBe(lower?.toLowerCase());
      else expect(upper).toBe(lower);
    });

    it('parses no value of another scheme', () => {
      const identity = locatorIdentityOf(scheme);

      expect(identity?.parse('zz://x')).toBeUndefined();
      expect(identity?.parse('/repo/a.md')).toBeUndefined();
    });
  });

  it('puts the selector position where the suffix opens', () => {
    for (const [, values] of Object.entries(SAMPLES)) {
      for (const value of values) {
        const scheme = parsePathScheme(value)?.scheme ?? '';
        const parsed = locatorIdentityOf(scheme)?.parse(value);

        if (parsed?.selector === undefined) continue;
        expect(parsed.selectorAt).toBeDefined();
        expect(value[parsed.selectorAt ?? 0]).toBe(':');
        expect(value.slice((parsed.selectorAt ?? 0) + 1)).toBe(parsed.selector);
      }
    }
  });

  describe('registration', () => {
    const fake = (...schemes: [string, ...Array<string>]): LocatorIdentity => ({
      schemes,
      parse: () => undefined,
    });

    it('refuses a duplicate scheme', () => {
      expect(() => indexLocatorIdentities([fake('zz'), fake('zz')])).toThrow(
        /registered twice/u,
      );
    });

    it('refuses a scheme in upper case and the file scheme', () => {
      expect(() => indexLocatorIdentities([fake('ZZ')])).toThrow(
        /cannot be registered/u,
      );

      expect(() => indexLocatorIdentities([fake('file')])).toThrow(
        /cannot be registered/u,
      );
    });
  });

  describe('install', () => {
    // The setup file installs the built-ins, so this loads fresh modules.
    async function install(...contributed: ReadonlyArray<LocatorIdentity>) {
      vi.resetModules();

      const [point, feature, features, identities] = await Promise.all([
        import('../features/extension-point.js'),
        import('../features/feature.js'),
        import('../features/registry.js'),
        import('./locator-identity.js'),
      ]);

      features.installFeatures([
        feature.defineFeature({
          id: 'test',
          contributes: contributed.map((identity) =>
            point.contribute(identities.LOCATOR_IDENTITY_POINT, identity),
          ),
        }),
      ]);
    }

    const fake = (scheme: string): LocatorIdentity => ({
      schemes: [scheme],
      parse: () => undefined,
    });

    it('fails on a scheme two features contribute', async () => {
      await expect(install(fake('zz'), fake('zz'))).rejects.toThrow(
        /registered twice/u,
      );
    });

    it('fails on a scheme in upper case', async () => {
      await expect(install(fake('ZZ'))).rejects.toThrow(
        /cannot be registered/u,
      );
    });
  });
});
