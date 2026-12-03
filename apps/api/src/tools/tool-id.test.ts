import { matchesAllowedToolId } from './tool-id';

describe('matchesAllowedToolId', () => {
  it('matches an exact id and a terminal-wildcard namespace', () => {
    expect(matchesAllowedToolId('mcp__web__a', ['mcp__web__a'], false)).toBe(
      true,
    );
    expect(matchesAllowedToolId('mcp__web__a', ['mcp__web__*'], false)).toBe(
      true,
    );
    expect(matchesAllowedToolId('mcp__other__a', ['mcp__web__*'], false)).toBe(
      false,
    );
  });

  it('lets an exclusion rule outrank an inclusion, in either order', () => {
    expect(
      matchesAllowedToolId(
        'mcp__web__a',
        ['mcp__web__*', '!mcp__web__a'],
        false,
      ),
    ).toBe(false);
    expect(
      matchesAllowedToolId(
        'mcp__web__a',
        ['!mcp__web__a', 'mcp__web__*'],
        false,
      ),
    ).toBe(false);
    expect(
      matchesAllowedToolId(
        'mcp__web__b',
        ['mcp__web__*', '!mcp__web__a'],
        false,
      ),
    ).toBe(true);
  });

  it('excludes a whole namespace with a wildcard exclusion', () => {
    expect(
      matchesAllowedToolId(
        'mcp__web__a',
        ['mcp__web__*', '!mcp__web__*'],
        false,
      ),
    ).toBe(false);
  });

  it('never offers a tool that only an exclusion rule names', () => {
    expect(matchesAllowedToolId('mcp__web__a', ['!mcp__web__b'], false)).toBe(
      false,
    );
  });

  it('admits an operator-only rule for operator candidates alone', () => {
    const rules = ['operator:mcp__web__*'];

    expect(matchesAllowedToolId('mcp__web__a', rules, false)).toBe(true);
    expect(matchesAllowedToolId('mcp__web__a', rules, true)).toBe(false);
    expect(
      matchesAllowedToolId('mcp__web__a', [...rules, 'mcp__web__a'], true),
    ).toBe(true);
    expect(
      matchesAllowedToolId('mcp__web__a', [...rules, '!mcp__web__a'], false),
    ).toBe(false);
  });
});
