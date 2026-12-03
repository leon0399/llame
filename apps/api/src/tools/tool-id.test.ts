import { matchesAllowedToolId } from './tool-id';

describe('matchesAllowedToolId', () => {
  it('matches an exact id and a terminal-wildcard namespace', () => {
    expect(matchesAllowedToolId('mcp__web__a', ['mcp__web__a'])).toBe(true);
    expect(matchesAllowedToolId('mcp__web__a', ['mcp__web__*'])).toBe(true);
    expect(matchesAllowedToolId('mcp__other__a', ['mcp__web__*'])).toBe(false);
  });

  it('lets an exclusion rule outrank an inclusion, in either order', () => {
    expect(
      matchesAllowedToolId('mcp__web__a', ['mcp__web__*', '!mcp__web__a']),
    ).toBe(false);
    expect(
      matchesAllowedToolId('mcp__web__a', ['!mcp__web__a', 'mcp__web__*']),
    ).toBe(false);
    expect(
      matchesAllowedToolId('mcp__web__b', ['mcp__web__*', '!mcp__web__a']),
    ).toBe(true);
  });

  it('excludes a whole namespace with a wildcard exclusion', () => {
    expect(
      matchesAllowedToolId('mcp__web__a', ['mcp__web__*', '!mcp__web__*']),
    ).toBe(false);
  });

  it('never offers a tool that only an exclusion rule names', () => {
    expect(matchesAllowedToolId('mcp__web__a', ['!mcp__web__b'])).toBe(false);
  });
});
