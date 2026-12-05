/**
 * Pins how every locator scheme behaves today across the sites that each keep
 * their own scheme list: permission projection, the `stop` jobs projection,
 * the `read` dispatch table, grep scope refusal and projection, prompt-import
 * planning and labels. One row per submitted spelling, with the expected value
 * written out, so a change that derives those sites from one table must
 * reproduce every cell or edit this file in the open. A fake `zz://` scheme
 * stands for any scheme no site knows.
 */
import { describe, expect, it } from 'vitest';

import { parsePathScheme } from '@workspace/native-file-tools';

import {
  locatorIdentities,
  locatorIdentityOf,
} from '../../locators/locator-identity';
import { createPromptImportsItem } from '../../chats/prompt-imports-item';
import { resolvePromptImports } from '../../prompt-imports/prompt-imports';
import { projectGrepScope } from './grep-scopes';
import { refuseUnsearchableGrepScopes } from './grep-scopes';
import {
  nativeReadTool,
  readAcceptsScheme,
  readLocatorSchemes,
} from '../native-files';
import {
  nativeFileProjection,
  projectNativeFilePath,
  withoutReadSelector,
} from '../permissions/locator-projection';
import { type ToolContext } from '../types';
import {
  createWorkspaceRootCell,
  resolveMachinePath,
} from '../../machines/workspace-path';
import { bindOwnerRunner } from '../../db/tenant-db.service';

const UUID = '0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f';

const LOCATOR_CONTEXT = {
  defaultMachine: 'host-a',
  localMachine: 'host-a',
  workspaceRoot: '/repo',
};

/** A context with no Knowledge, skill catalog, media store, or SSH client. */
const BARE_CONTEXT: ToolContext = {
  configuredCredentials: [],
  userId: 'owner-a',
  chatId: 'chat-a',
  ownerDb: bindOwnerRunner(
    { runAs: () => Promise.reject(new Error('unused')) },
    'owner-a',
  ),
  workspaceRoot: createWorkspaceRootCell('/repo'),
  defaultMachine: 'host-a',
  localMachine: 'host-a',
};

/** `[canonical, projected path on the Machine]` of one projection. */
type Projection = readonly [string, string | undefined];

type ProjectionRow = readonly [
  input: string,
  resolved: 'machine' | 'scheme' | 'invalid',
  read: Projection,
  mutation: Projection,
  withoutSelector: string,
  stopJobs: string,
];

/**
 * Columns: `resolveMachinePath` kind; `read` projection; `edit`/`write`
 * projection (the suffix stays); `withoutReadSelector`; the `jobs` entry the
 * `stop` projection matches.
 */
const PROJECTION_ROWS: ReadonlyArray<ProjectionRow> = [
  [
    '/repo/a.md',
    'machine',
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    '/repo/a.md',
    '/repo/a.md',
  ],
  [
    '/repo/a.md:5-10',
    'machine',
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    ['machine://host-a/repo/a.md:5-10', '/repo/a.md:5-10'],
    '/repo/a.md',
    '/repo/a.md:5-10',
  ],
  [
    'a.md:5-10',
    'machine',
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    ['machine://host-a/repo/a.md:5-10', '/repo/a.md:5-10'],
    'a.md',
    'a.md:5-10',
  ],
  [
    'file:///repo/a.md',
    'machine',
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    'file:///repo/a.md',
    'file:///repo/a.md',
  ],
  [
    'file:///repo/a.md:5-10',
    'machine',
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    ['machine://host-a/repo/a.md:5-10', '/repo/a.md:5-10'],
    'file:///repo/a.md',
    'file:///repo/a.md:5-10',
  ],
  [
    'file:///repo/a.md%3A5-10',
    'machine',
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    ['machine://host-a/repo/a.md:5-10', '/repo/a.md:5-10'],
    'file:///repo/a.md',
    'file:///repo/a.md%3A5-10',
  ],
  [
    'machine://host-a/repo/a.md',
    'machine',
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    'machine://host-a/repo/a.md',
    'machine://host-a/repo/a.md',
  ],
  [
    'machine://host-a/repo/a.md:5-10',
    'machine',
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    ['machine://host-a/repo/a.md:5-10', '/repo/a.md:5-10'],
    'machine://host-a/repo/a.md',
    'machine://host-a/repo/a.md:5-10',
  ],
  [
    'MACHINE://HOST-A/repo/a.md',
    'machine',
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    ['machine://host-a/repo/a.md', '/repo/a.md'],
    'MACHINE://HOST-A/repo/a.md',
    'MACHINE://HOST-A/repo/a.md',
  ],
  [
    'machine://host-a/repo/%2E/a.md',
    'machine',
    ['machine://host-a/repo/./a.md', '/repo/./a.md'],
    ['machine://host-a/repo/./a.md', '/repo/./a.md'],
    'machine://host-a/repo/%2E/a.md',
    'machine://host-a/repo/%2E/a.md',
  ],
  [
    'machine://',
    'scheme',
    ['machine://', undefined],
    ['machine://', undefined],
    'machine://',
    'machine://',
  ],
  [
    'kb://notes/a.md',
    'scheme',
    ['kb://notes/a.md', undefined],
    ['kb://notes/a.md', undefined],
    'kb://notes/a.md',
    'kb://notes/a.md',
  ],
  [
    'kb://notes/a.md:3-5',
    'scheme',
    ['kb://notes/a.md', undefined],
    ['kb://notes/a.md:3-5', undefined],
    'kb://notes/a.md',
    'kb://notes/a.md:3-5',
  ],
  [
    'KB://notes/a.md:3-5',
    'scheme',
    ['kb://notes/a.md', undefined],
    ['kb://notes/a.md:3-5', undefined],
    'KB://notes/a.md',
    'KB://notes/a.md:3-5',
  ],
  [
    'kb://notes/%2E/a.md',
    'scheme',
    ['kb://notes/%2E/a.md', undefined],
    ['kb://notes/%2E/a.md', undefined],
    'kb://notes/%2E/a.md',
    'kb://notes/%2E/a.md',
  ],
  [
    'kb://',
    'scheme',
    ['kb://', undefined],
    ['kb://', undefined],
    'kb://',
    'kb://',
  ],
  [
    'kb://a:b/notes.md',
    'scheme',
    ['kb://a:b/notes.md', undefined],
    ['kb://a:b/notes.md', undefined],
    'kb://a:b/notes.md',
    'kb://a:b/notes.md',
  ],
  // A colon in the Space id: the selector-free text cuts at the first colon
  // after the scheme, not at the selector.
  [
    'kb://a:b/notes.md:3-5',
    'scheme',
    ['kb://a', undefined],
    ['kb://a:b/notes.md:3-5', undefined],
    'kb://a',
    'kb://a:b/notes.md:3-5',
  ],
  [
    'skill://pdf/SKILL.md',
    'scheme',
    ['skill://pdf/SKILL.md', undefined],
    ['skill://pdf/SKILL.md', undefined],
    'skill://pdf/SKILL.md',
    'skill://pdf/SKILL.md',
  ],
  [
    'skill://pdf/SKILL.md:1-5',
    'scheme',
    ['skill://pdf/SKILL.md', undefined],
    ['skill://pdf/SKILL.md:1-5', undefined],
    'skill://pdf/SKILL.md',
    'skill://pdf/SKILL.md:1-5',
  ],
  [
    'SKILL://pdf/SKILL.md',
    'scheme',
    ['skill://pdf/SKILL.md', undefined],
    ['skill://pdf/SKILL.md', undefined],
    'SKILL://pdf/SKILL.md',
    'SKILL://pdf/SKILL.md',
  ],
  [
    'skill://',
    'scheme',
    ['skill://', undefined],
    ['skill://', undefined],
    'skill://',
    'skill://',
  ],
  [
    `media://${UUID}`,
    'scheme',
    [`media://${UUID}`, undefined],
    [`media://${UUID}`, undefined],
    `media://${UUID}`,
    `media://${UUID}`,
  ],
  [
    `media://${UUID}:1-2`,
    'scheme',
    [`media://${UUID}`, undefined],
    [`media://${UUID}:1-2`, undefined],
    `media://${UUID}`,
    `media://${UUID}:1-2`,
  ],
  [
    `MEDIA://${UUID}`,
    'scheme',
    [`media://${UUID}`, undefined],
    [`media://${UUID}`, undefined],
    `MEDIA://${UUID}`,
    `MEDIA://${UUID}`,
  ],
  [
    'http://example.com/a.md',
    'scheme',
    ['http://example.com/a.md', undefined],
    ['http://example.com/a.md', undefined],
    'http://example.com/a.md',
    'http://example.com/a.md',
  ],
  [
    'https://example.com/a.md:5-10',
    'scheme',
    ['https://example.com/a.md', undefined],
    ['https://example.com/a.md:5-10', undefined],
    'https://example.com/a.md',
    'https://example.com/a.md:5-10',
  ],
  [
    'HTTPS://Example.com/a.md',
    'scheme',
    ['https://example.com/a.md', undefined],
    ['https://example.com/a.md', undefined],
    'HTTPS://Example.com/a.md',
    'HTTPS://Example.com/a.md',
  ],
  [
    'https://example.com/%31:5-10',
    'scheme',
    ['https://example.com/1', undefined],
    ['https://example.com/1:5-10', undefined],
    'https://example.com/%31',
    'https://example.com/%31:5-10',
  ],
  [
    'https://example.com:8080/a.md',
    'scheme',
    ['https://example.com:8080/a.md', undefined],
    ['https://example.com:8080/a.md', undefined],
    'https://example.com:8080/a.md',
    'https://example.com:8080/a.md',
  ],
  [
    'https://example.com/a.md#frag',
    'scheme',
    ['https://example.com/a.md', undefined],
    ['https://example.com/a.md', undefined],
    'https://example.com/a.md#frag',
    'https://example.com/a.md#frag',
  ],
  [
    'ssh://Box/etc/hostname',
    'scheme',
    ['ssh://Box/etc/hostname', undefined],
    ['ssh://Box/etc/hostname', undefined],
    'ssh://Box/etc/hostname',
    'ssh://Box/etc/hostname',
  ],
  [
    'ssh://Box/etc/hostname:5-10',
    'scheme',
    ['ssh://Box/etc/hostname', undefined],
    ['ssh://Box/etc/hostname:5-10', undefined],
    'ssh://Box/etc/hostname',
    'ssh://Box/etc/hostname:5-10',
  ],
  [
    'SSH://BOX/etc/hostname',
    'scheme',
    ['ssh://BOX/etc/hostname', undefined],
    ['ssh://BOX/etc/hostname', undefined],
    'SSH://BOX/etc/hostname',
    'SSH://BOX/etc/hostname',
  ],
  [
    'artifact://grep-1',
    'scheme',
    ['artifact://grep-1', undefined],
    ['artifact://grep-1', undefined],
    'artifact://grep-1',
    'artifact://grep-1',
  ],
  [
    'artifact://bash-2/stdout:5-10',
    'scheme',
    ['artifact://bash-2/stdout', undefined],
    ['artifact://bash-2/stdout:5-10', undefined],
    'artifact://bash-2/stdout',
    'artifact://bash-2/stdout:5-10',
  ],
  [
    'ARTIFACT://grep-1',
    'scheme',
    ['artifact://grep-1', undefined],
    ['artifact://grep-1', undefined],
    'ARTIFACT://grep-1',
    'ARTIFACT://grep-1',
  ],
  [
    'job://j1',
    'scheme',
    ['job://j1', undefined],
    ['job://j1', undefined],
    'job://j1',
    'job://j1',
  ],
  [
    'JOB://j1',
    'scheme',
    ['job://j1', undefined],
    ['job://j1', undefined],
    'JOB://j1',
    'job://j1',
  ],
  [
    'job://j1:5-10',
    'scheme',
    ['job://j1', undefined],
    ['job://j1:5-10', undefined],
    'job://j1',
    'job://j1:5-10',
  ],
  [
    `chat://${UUID}/1`,
    'scheme',
    [`chat://${UUID}/1`, undefined],
    [`chat://${UUID}/1`, undefined],
    `chat://${UUID}/1`,
    `chat://${UUID}/1`,
  ],
  [
    `CHAT://${UUID.toUpperCase()}/1`,
    'scheme',
    [`chat://${UUID}/1`, undefined],
    [`chat://${UUID}/1`, undefined],
    `chat://${UUID}/1`,
    `CHAT://${UUID.toUpperCase()}/1`,
  ],
  [
    `chat://${UUID}/1:m5+2`,
    'scheme',
    [`chat://${UUID}/1`, undefined],
    [`chat://${UUID}/1`, undefined],
    `chat://${UUID}/1`,
    `chat://${UUID}/1:m5+2`,
  ],
  [
    `projects://${UUID}`,
    'scheme',
    [`projects://${UUID}`, undefined],
    [`projects://${UUID}`, undefined],
    `projects://${UUID}`,
    `projects://${UUID}`,
  ],
  [
    `projects://${UUID}:5-10`,
    'scheme',
    [`projects://${UUID}`, undefined],
    [`projects://${UUID}:5-10`, undefined],
    `projects://${UUID}`,
    `projects://${UUID}:5-10`,
  ],
  [
    `projects://${UUID}/x.md:5-10`,
    'scheme',
    [`projects://${UUID}/x.md:5-10`, undefined],
    [`projects://${UUID}/x.md:5-10`, undefined],
    `projects://${UUID}/x.md:5-10`,
    `projects://${UUID}/x.md:5-10`,
  ],
  [
    `PROJECTS://${UUID}`,
    'scheme',
    [`projects://${UUID}`, undefined],
    [`projects://${UUID}`, undefined],
    `projects://${UUID}`,
    `PROJECTS://${UUID}`,
  ],
  [
    'zz://x',
    'invalid',
    ['zz://x', undefined],
    ['zz://x', undefined],
    'zz://x',
    'zz://x',
  ],
  [
    'ZZ://x',
    'invalid',
    ['ZZ://x', undefined],
    ['ZZ://x', undefined],
    'ZZ://x',
    'ZZ://x',
  ],
  [
    'zz://x:5-10',
    'invalid',
    ['zz://x:5-10', undefined],
    ['zz://x:5-10', undefined],
    'zz://x',
    'zz://x:5-10',
  ],
];

/** The refusal message of an unsearchable scope; every refusal is `invalid_path`. */
type GrepRow = readonly [
  input: string,
  refusal: string | undefined,
  prefix: string,
  projectedPath: string | undefined,
];

/**
 * Columns: the pre-policy refusal (none for a searchable scope) and
 * `projectGrepScope`'s canonical prefix and decoded path.
 */
const GREP_ROWS: ReadonlyArray<GrepRow> = [
  ['/repo/a.md', undefined, 'machine://host-a/repo/a.md', '/repo/a.md'],
  [
    '/repo/a.md:5-10',
    undefined,
    'machine://host-a/repo/a.md%3A5-10',
    '/repo/a.md:5-10',
  ],
  [
    'a.md:5-10',
    undefined,
    'machine://host-a/repo/a.md%3A5-10',
    '/repo/a.md:5-10',
  ],
  ['file:///repo/a.md', undefined, 'machine://host-a/repo/a.md', '/repo/a.md'],
  [
    'file:///repo/a.md:5-10',
    undefined,
    'machine://host-a/repo/a.md%3A5-10',
    '/repo/a.md:5-10',
  ],
  [
    'file:///repo/a.md%3A5-10',
    undefined,
    'machine://host-a/repo/a.md%3A5-10',
    '/repo/a.md:5-10',
  ],
  [
    'machine://host-a/repo/a.md',
    undefined,
    'machine://host-a/repo/a.md',
    '/repo/a.md',
  ],
  [
    'machine://host-a/repo/a.md:5-10',
    undefined,
    'machine://host-a/repo/a.md%3A5-10',
    '/repo/a.md:5-10',
  ],
  [
    'MACHINE://HOST-A/repo/a.md',
    undefined,
    'machine://host-a/repo/a.md',
    '/repo/a.md',
  ],
  [
    'machine://host-a/repo/%2E/a.md',
    undefined,
    'machine://host-a/repo/a.md',
    '/repo/a.md',
  ],
  [
    'machine://',
    'A machine:// scope must name a Machine and an absolute path.',
    'machine://',
    undefined,
  ],
  ['kb://notes/a.md', undefined, 'kb://notes/a.md', undefined],
  [
    'kb://notes/a.md:3-5',
    'Write a literal colon in a kb:// scope as %3A; grep parses no selector.',
    'kb://notes/a.md:3-5',
    undefined,
  ],
  [
    'KB://notes/a.md:3-5',
    'Write a literal colon in a kb:// scope as %3A; grep parses no selector.',
    'kb://notes/a.md:3-5',
    undefined,
  ],
  ['kb://notes/%2E/a.md', undefined, 'kb://notes/%2E/a.md', undefined],
  // A scope its grammar refuses is still cut at the first glob, after its
  // logical authority, which is never cut.
  ['kb://a:b/notes.md', undefined, 'kb://a:b/notes.md', undefined],
  ['kb://notes/../a*.md', undefined, 'kb://notes/../', undefined],
  ['skill://pdf/../a*.md', undefined, 'skill://pdf/../', undefined],
  ['kb://notes/a%ZZ*.md', undefined, 'kb://notes', undefined],
  ['kb://', undefined, 'kb://', undefined],
  ['skill://pdf/SKILL.md', undefined, 'skill://pdf/SKILL.md', undefined],
  [
    'skill://pdf/SKILL.md:1-5',
    'Write a literal colon in a skill:// scope as %3A; grep parses no selector.',
    'skill://pdf/SKILL.md:1-5',
    undefined,
  ],
  ['SKILL://pdf/SKILL.md', undefined, 'skill://pdf/SKILL.md', undefined],
  ['skill://', undefined, 'skill://', undefined],
  [
    `media://${UUID}`,
    'A media:// locator holds no text to search.',
    `media://${UUID}`,
    undefined,
  ],
  [
    `media://${UUID}:1-2`,
    'A media:// locator holds no text to search.',
    `media://${UUID}:1-2`,
    undefined,
  ],
  [
    `MEDIA://${UUID}`,
    'A media:// locator holds no text to search.',
    `media://${UUID}`,
    undefined,
  ],
  [
    'http://example.com/a.md',
    'A web locator is fetched, not searched; read one page instead.',
    'http://example.com/a.md',
    undefined,
  ],
  [
    'https://example.com/a.md:5-10',
    'A web locator is fetched, not searched; read one page instead.',
    'https://example.com/a.md:5-10',
    undefined,
  ],
  [
    'HTTPS://Example.com/a.md',
    'A web locator is fetched, not searched; read one page instead.',
    'https://example.com/a.md',
    undefined,
  ],
  [
    'https://example.com/%31:5-10',
    'A web locator is fetched, not searched; read one page instead.',
    'https://example.com/1:5-10',
    undefined,
  ],
  [
    'https://example.com:8080/a.md',
    'A web locator is fetched, not searched; read one page instead.',
    'https://example.com:8080/a.md',
    undefined,
  ],
  [
    'https://example.com/a.md#frag',
    'A web locator is fetched, not searched; read one page instead.',
    'https://example.com/a.md',
    undefined,
  ],
  [
    'ssh://Box/etc/hostname',
    'This path scheme cannot be searched.',
    'ssh://Box/etc/hostname',
    undefined,
  ],
  [
    'ssh://Box/etc/hostname:5-10',
    'This path scheme cannot be searched.',
    'ssh://Box/etc/hostname:5-10',
    undefined,
  ],
  [
    'SSH://BOX/etc/hostname',
    'This path scheme cannot be searched.',
    'ssh://BOX/etc/hostname',
    undefined,
  ],
  [
    'artifact://grep-1',
    'This path scheme cannot be searched.',
    'artifact://grep-1',
    undefined,
  ],
  [
    'artifact://bash-2/stdout:5-10',
    'This path scheme cannot be searched.',
    'artifact://bash-2/stdout:5-10',
    undefined,
  ],
  [
    'ARTIFACT://grep-1',
    'This path scheme cannot be searched.',
    'artifact://grep-1',
    undefined,
  ],
  ['job://j1', 'This path scheme cannot be searched.', 'job://j1', undefined],
  ['JOB://j1', 'This path scheme cannot be searched.', 'job://j1', undefined],
  [
    'job://j1:5-10',
    'This path scheme cannot be searched.',
    'job://j1:5-10',
    undefined,
  ],
  [
    `chat://${UUID}/1`,
    'This path scheme cannot be searched.',
    `chat://${UUID}/1`,
    undefined,
  ],
  [
    `CHAT://${UUID.toUpperCase()}/1`,
    'This path scheme cannot be searched.',
    `chat://${UUID}/1`,
    undefined,
  ],
  [
    `chat://${UUID}/1:m5+2`,
    'This path scheme cannot be searched.',
    `chat://${UUID}/1`,
    undefined,
  ],
  [
    `projects://${UUID}`,
    'This path scheme cannot be searched.',
    `projects://${UUID}`,
    undefined,
  ],
  [
    `projects://${UUID}:5-10`,
    'This path scheme cannot be searched.',
    `projects://${UUID}:5-10`,
    undefined,
  ],
  [
    `projects://${UUID}/x.md:5-10`,
    'This path scheme cannot be searched.',
    `projects://${UUID}/x.md:5-10`,
    undefined,
  ],
  [
    `PROJECTS://${UUID}`,
    'This path scheme cannot be searched.',
    `projects://${UUID}`,
    undefined,
  ],
  ['zz://x', 'This path scheme cannot be searched.', 'zz://x', undefined],
  ['ZZ://x', 'This path scheme cannot be searched.', 'ZZ://x', undefined],
  [
    'zz://x:5-10',
    'This path scheme cannot be searched.',
    'zz://x:5-10',
    undefined,
  ],
];

type ReaderRow = [
  input: string,
  accepted: boolean,
  readerFailure: 'invalid_path' | 'skill_catalog_unavailable' | undefined,
  readerMessage?: string,
];

/**
 * Columns: `readAcceptsScheme` of the parsed lower-cased scheme, and the
 * result of `read` on a context where the scheme's dependency is absent.
 * Only the schemes with an availability dependency (and the fake scheme) are
 * executed.
 */
const READER_ROWS: Array<ReaderRow> = [
  ['file:///repo/a.md', false, undefined],
  ['file:///repo/a.md:5-10', false, undefined],
  ['file:///repo/a.md%3A5-10', false, undefined],
  ['machine://host-a/repo/a.md', true, undefined],
  ['machine://host-a/repo/a.md:5-10', true, undefined],
  ['MACHINE://HOST-A/repo/a.md', true, undefined],
  ['machine://host-a/repo/%2E/a.md', true, undefined],
  ['machine://', true, undefined],
  ['kb://notes/a.md', true, undefined],
  ['kb://notes/a.md:3-5', true, undefined],
  ['KB://notes/a.md:3-5', true, undefined],
  ['kb://notes/%2E/a.md', true, undefined],
  ['kb://', true, undefined],
  [
    'skill://pdf/SKILL.md',
    true,
    'skill_catalog_unavailable',
    'The skill catalog is unavailable.',
  ],
  [
    'skill://pdf/SKILL.md:1-5',
    true,
    'skill_catalog_unavailable',
    'The skill catalog is unavailable.',
  ],
  [
    'SKILL://pdf/SKILL.md',
    true,
    'skill_catalog_unavailable',
    'The skill catalog is unavailable.',
  ],
  [
    'skill://',
    true,
    'skill_catalog_unavailable',
    'The skill catalog is unavailable.',
  ],
  [
    `media://${UUID}`,
    true,
    'invalid_path',
    'This path scheme is not available.',
  ],
  [
    `media://${UUID}:1-2`,
    true,
    'invalid_path',
    'This path scheme is not available.',
  ],
  [
    `MEDIA://${UUID}`,
    true,
    'invalid_path',
    'This path scheme is not available.',
  ],
  ['http://example.com/a.md', true, undefined],
  ['https://example.com/a.md:5-10', true, undefined],
  ['HTTPS://Example.com/a.md', true, undefined],
  ['https://example.com/%31:5-10', true, undefined],
  ['https://example.com:8080/a.md', true, undefined],
  ['https://example.com/a.md#frag', true, undefined],
  [
    'ssh://Box/etc/hostname',
    true,
    'invalid_path',
    'This path scheme is not available.',
  ],
  [
    'ssh://Box/etc/hostname:5-10',
    true,
    'invalid_path',
    'This path scheme is not available.',
  ],
  [
    'SSH://BOX/etc/hostname',
    true,
    'invalid_path',
    'This path scheme is not available.',
  ],
  ['artifact://grep-1', true, undefined],
  ['artifact://bash-2/stdout:5-10', true, undefined],
  ['ARTIFACT://grep-1', true, undefined],
  ['job://j1', true, undefined],
  ['JOB://j1', true, undefined],
  ['job://j1:5-10', true, undefined],
  [`chat://${UUID}/1`, true, undefined],
  [`CHAT://${UUID.toUpperCase()}/1`, true, undefined],
  [`chat://${UUID}/1:m5+2`, true, undefined],
  [`projects://${UUID}`, true, undefined],
  [`projects://${UUID}:5-10`, true, undefined],
  [`projects://${UUID}/x.md:5-10`, true, undefined],
  [`PROJECTS://${UUID}`, true, undefined],
  ['zz://x', false, 'invalid_path', 'This path scheme is not available.'],
  ['ZZ://x', false, 'invalid_path', 'This path scheme is not available.'],
  ['zz://x:5-10', false, 'invalid_path', 'This path scheme is not available.'],
];

/** The probes a target causes, joined, or `direct` for a read with no probe. */
type PlanOutcome = string;

type AvailabilityPlans = {
  readonly on: PlanOutcome;
  readonly off: PlanOutcome;
  readonly knowledge: PlanOutcome;
  readonly machine: PlanOutcome;
  readonly ssh: PlanOutcome;
};

/** The same outcome in every availability configuration. */
function all(outcome: PlanOutcome): AvailabilityPlans {
  return {
    on: outcome,
    off: outcome,
    knowledge: outcome,
    machine: outcome,
    ssh: outcome,
  };
}

type ImportRow = readonly [
  input: string,
  plans: AvailabilityPlans,
  label: string,
];

/**
 * Columns: what `resolvePromptImports` does with `@<input>` when every
 * availability flag is on, all off, and each flag alone on (a probe name, `direct`
 * for a read without a probe, `prose` for neither; a Machine target with a
 * selector probes its literal path first, so it reads `machine+machine`);
 * and the label the prompt-imports notice prints for the target.
 */
const IMPORT_ROWS: ReadonlyArray<ImportRow> = [
  [
    '/repo/a.md',
    {
      on: 'machine',
      off: 'prose',
      knowledge: 'prose',
      machine: 'machine',
      ssh: 'prose',
    },
    '/repo/a.md',
  ],
  [
    '/repo/a.md:5-10',
    {
      on: 'machine+machine',
      off: 'prose',
      knowledge: 'prose',
      machine: 'machine+machine',
      ssh: 'prose',
    },
    '/repo/a.md:L5-10',
  ],
  [
    'a.md:5-10',
    {
      on: 'machine+machine',
      off: 'prose',
      knowledge: 'prose',
      machine: 'machine+machine',
      ssh: 'prose',
    },
    'a.md:L5-10',
  ],
  [
    'file:///repo/a.md',
    {
      on: 'machine',
      off: 'prose',
      knowledge: 'prose',
      machine: 'machine',
      ssh: 'prose',
    },
    'file:///repo/a.md',
  ],
  [
    'file:///repo/a.md:5-10',
    {
      on: 'machine+machine',
      off: 'prose',
      knowledge: 'prose',
      machine: 'machine+machine',
      ssh: 'prose',
    },
    'file:///repo/a.md:L5-10',
  ],
  [
    'file:///repo/a.md%3A5-10',
    {
      on: 'machine+machine',
      off: 'prose',
      knowledge: 'prose',
      machine: 'machine+machine',
      ssh: 'prose',
    },
    'file:///repo/a.md%3A5-10',
  ],
  [
    'machine://host-a/repo/a.md',
    {
      on: 'machine',
      off: 'prose',
      knowledge: 'prose',
      machine: 'machine',
      ssh: 'prose',
    },
    'machine://host-a/repo/a.md',
  ],
  [
    'machine://host-a/repo/a.md:5-10',
    {
      on: 'machine+machine',
      off: 'prose',
      knowledge: 'prose',
      machine: 'machine+machine',
      ssh: 'prose',
    },
    'machine://host-a/repo/a.md:L5-10',
  ],
  [
    'MACHINE://HOST-A/repo/a.md',
    {
      on: 'machine',
      off: 'prose',
      knowledge: 'prose',
      machine: 'machine',
      ssh: 'prose',
    },
    'MACHINE://HOST-A/repo/a.md',
  ],
  [
    'machine://host-a/repo/%2E/a.md',
    {
      on: 'machine',
      off: 'prose',
      knowledge: 'prose',
      machine: 'machine',
      ssh: 'prose',
    },
    'machine://host-a/repo/%2E/a.md',
  ],
  [
    'machine://',
    {
      on: 'direct',
      off: 'prose',
      knowledge: 'prose',
      machine: 'direct',
      ssh: 'prose',
    },
    'machine://',
  ],
  [
    'kb://notes/a.md',
    {
      on: 'knowledge',
      off: 'prose',
      knowledge: 'knowledge',
      machine: 'prose',
      ssh: 'prose',
    },
    'kb://notes/a.md',
  ],
  [
    'kb://notes/a.md:3-5',
    {
      on: 'knowledge',
      off: 'prose',
      knowledge: 'knowledge',
      machine: 'prose',
      ssh: 'prose',
    },
    'kb://notes/a.md:L3-5',
  ],
  [
    'KB://notes/a.md:3-5',
    {
      on: 'knowledge',
      off: 'prose',
      knowledge: 'knowledge',
      machine: 'prose',
      ssh: 'prose',
    },
    'KB://notes/a.md:L3-5',
  ],
  [
    'kb://notes/%2E/a.md',
    {
      on: 'knowledge',
      off: 'prose',
      knowledge: 'knowledge',
      machine: 'prose',
      ssh: 'prose',
    },
    'kb://notes/%2E/a.md',
  ],
  [
    'kb://',
    {
      on: 'knowledge',
      off: 'prose',
      knowledge: 'knowledge',
      machine: 'prose',
      ssh: 'prose',
    },
    'kb://',
  ],
  ['skill://pdf/SKILL.md', all('direct'), 'skill://pdf/SKILL.md'],
  ['skill://pdf/SKILL.md:1-5', all('direct'), 'skill://pdf/SKILL.md:L1-5'],
  ['SKILL://pdf/SKILL.md', all('direct'), 'SKILL://pdf/SKILL.md'],
  ['skill://', all('direct'), 'skill://'],
  [`media://${UUID}`, all('media'), `media://${UUID}`],
  [`media://${UUID}:1-2`, all('media'), `media://${UUID}:L1-2`],
  [`MEDIA://${UUID}`, all('media'), `MEDIA://${UUID}`],
  ['http://example.com/a.md', all('direct'), 'http://example.com/a.md'],
  [
    'https://example.com/a.md:5-10',
    all('direct'),
    'https://example.com/a.md:L5-10',
  ],
  ['HTTPS://Example.com/a.md', all('direct'), 'HTTPS://Example.com/a.md'],
  [
    'https://example.com/%31:5-10',
    all('direct'),
    'https://example.com/%31:L5-10',
  ],
  [
    'https://example.com:8080/a.md',
    all('direct'),
    'https://example.com:8080/a.md',
  ],
  [
    'https://example.com/a.md#frag',
    all('direct'),
    'https://example.com/a.md#frag',
  ],
  [
    'ssh://Box/etc/hostname',
    {
      on: 'direct',
      off: 'prose',
      knowledge: 'prose',
      machine: 'prose',
      ssh: 'direct',
    },
    'ssh://Box/etc/hostname',
  ],
  [
    'ssh://Box/etc/hostname:5-10',
    {
      on: 'direct',
      off: 'prose',
      knowledge: 'prose',
      machine: 'prose',
      ssh: 'direct',
    },
    'ssh://Box/etc/hostname:L5-10',
  ],
  [
    'SSH://BOX/etc/hostname',
    {
      on: 'direct',
      off: 'prose',
      knowledge: 'prose',
      machine: 'prose',
      ssh: 'direct',
    },
    'SSH://BOX/etc/hostname',
  ],
  ['artifact://grep-1', all('prose'), 'artifact://grep-1'],
  [
    'artifact://bash-2/stdout:5-10',
    all('prose'),
    'artifact://bash-2/stdout:L5-10',
  ],
  ['ARTIFACT://grep-1', all('prose'), 'ARTIFACT://grep-1'],
  ['job://j1', all('prose'), 'job://j1'],
  ['JOB://j1', all('prose'), 'JOB://j1'],
  ['job://j1:5-10', all('prose'), 'job://j1:L5-10'],
  [`chat://${UUID}/1`, all('prose'), `chat://${UUID}/1`],
  [
    `CHAT://${UUID.toUpperCase()}/1`,
    all('prose'),
    `CHAT://${UUID.toUpperCase()}/1`,
  ],
  [`chat://${UUID}/1:m5+2`, all('prose'), `chat://${UUID}/1:m5+2`],
  [`projects://${UUID}`, all('direct'), `projects://${UUID}`],
  [`projects://${UUID}:5-10`, all('direct'), `projects://${UUID}:L5-10`],
  [
    `projects://${UUID}/x.md:5-10`,
    all('direct'),
    `projects://${UUID}/x.md:L5-10`,
  ],
  [`PROJECTS://${UUID}`, all('direct'), `PROJECTS://${UUID}`],
  ['zz://x', all('prose'), 'zz://x'],
  ['ZZ://x', all('prose'), 'ZZ://x'],
  ['zz://x:5-10', all('prose'), 'zz://x:L5-10'],
];

/** The five availability configurations, as the flags a request carries. */
const FLAG_SETS = {
  on: { knowledge: true, machine: true, ssh: true },
  off: { knowledge: false, machine: false, ssh: false },
  knowledge: { knowledge: true, machine: false, ssh: false },
  machine: { knowledge: false, machine: true, ssh: false },
  ssh: { knowledge: false, machine: false, ssh: true },
} as const;

async function planOf(
  input: string,
  flags: (typeof FLAG_SETS)[keyof typeof FLAG_SETS],
): Promise<PlanOutcome> {
  const probes: Array<string> = [];
  let reads = 0;

  await resolvePromptImports({
    text: `@${input}`,
    signal: new AbortController().signal,
    workspaceRoot: '/repo',
    localMachine: 'host-a',
    defaultMachine: 'host-a',
    knowledgeAvailable: flags.knowledge,
    machineAvailable: flags.machine,
    sshAvailable: flags.ssh,
    admitsRead: () => true,
    probeMachine: () => {
      probes.push('machine');

      return Promise.resolve(undefined);
    },
    probeKnowledge: () => {
      probes.push('knowledge');

      return Promise.resolve(undefined);
    },
    probeMedia: () => {
      probes.push('media');

      return Promise.resolve(undefined);
    },
    readImport: () => {
      reads += 1;

      return Promise.resolve({
        result: { status: 'success', truncated: false },
        text: 'body',
        admission: undefined,
      });
    },
    nowMs: () => 0,
  });

  if (probes.length > 0) return probes.join('+');

  return reads > 0 ? 'direct' : 'prose';
}

/** The label the notice prints for a target that was not imported. */
function labelOf(input: string): string | undefined {
  const item = createPromptImportsItem({
    retainedBefore: 0,
    runId: '11111111-2222-4333-8444-555555555555',
    outcomes: [{ locator: input, outcome: 'failed' }],
    omitted: [],
    retained: new Map(),
  });

  return /The prompt target `([\s\S]*)` was not imported\./u.exec(
    item.data.text ?? '',
  )?.[1];
}

describe('locator scheme conformance', () => {
  describe('permission projection', () => {
    it.each(PROJECTION_ROWS)('%s', (input, ...cells) => {
      const [resolved, read, mutation, withoutSelector, stopJobs] = cells;

      const project = (kind: 'read' | 'stop') =>
        nativeFileProjection(kind, LOCATOR_CONTEXT);

      const readProjection = project('read')(input);

      const mutationProjection = projectNativeFilePath(input, LOCATOR_CONTEXT);

      expect(resolveMachinePath(input, LOCATOR_CONTEXT).kind).toBe(resolved);
      expect([readProjection.canonical, readProjection.projectedPath]).toEqual(
        read,
      );
      expect([
        mutationProjection.canonical,
        mutationProjection.projectedPath,
      ]).toEqual(mutation);
      expect(withoutReadSelector(input)).toBe(withoutSelector);
      expect(project('stop')('jobs', input).canonical).toBe(stopJobs);
    });
  });

  describe('scheme folding', () => {
    it('gives every installed scheme a lower-case scheme in its canonical texts', () => {
      const covered = new Set<string>();

      for (const [input] of PROJECTION_ROWS) {
        const scheme = parsePathScheme(input)?.scheme;

        const identity =
          scheme === undefined ? undefined : locatorIdentityOf(scheme);

        if (scheme === undefined || identity === undefined) continue;
        const upper = `${scheme.toUpperCase()}${input.slice(scheme.length)}`;
        const parsed = identity.parse(upper);

        if (parsed === undefined) continue;
        covered.add(scheme);

        for (const text of [parsed.resource, parsed.literal])
          expect(text.startsWith(`${scheme}://`)).toBe(true);
      }

      expect([...covered].sort()).toEqual(
        locatorIdentities()
          .flatMap((identity) => identity.schemes)
          .sort(),
      );
    });
  });

  describe('grep scope', () => {
    it.each(GREP_ROWS)('%s', (input, refusal, prefix, projectedPath) => {
      expect(
        refuseUnsearchableGrepScopes({ scopes: [input] }, BARE_CONTEXT),
      ).toEqual(
        refusal === undefined
          ? undefined
          : { status: 'error', type: 'invalid_path', message: refusal },
      );

      const projected = projectGrepScope(input, LOCATOR_CONTEXT);

      expect([projected.prefix, projected.projectedPath]).toEqual([
        prefix,
        projectedPath,
      ]);
    });
  });

  describe('read dispatch and an unavailable reader', () => {
    it.each(READER_ROWS)(
      '%s',
      async (input, accepted, readerFailure, readerMessage) => {
        const scheme = parsePathScheme(input)?.scheme;

        expect(scheme !== undefined && readAcceptsScheme(scheme)).toBe(
          accepted,
        );

        if (readerFailure === undefined) return;

        await expect(
          nativeReadTool.execute(BARE_CONTEXT, { path: input }),
        ).resolves.toEqual({
          status: 'error',
          type: readerFailure,
          message: readerMessage,
        });
      },
    );
  });

  describe('prompt imports', () => {
    it.each(IMPORT_ROWS)('%s', async (input, plans, label) => {
      const actual = {
        on: await planOf(input, FLAG_SETS.on),
        off: await planOf(input, FLAG_SETS.off),
        knowledge: await planOf(input, FLAG_SETS.knowledge),
        machine: await planOf(input, FLAG_SETS.machine),
        ssh: await planOf(input, FLAG_SETS.ssh),
      };

      expect(actual).toEqual(plans);
      expect(labelOf(input)).toBe(label);
    });
  });

  describe('scheme sets', () => {
    // Three predicates stay three: known to the path resolver, dispatched by
    // `read`, and available per call. The first two differ only by `machine`,
    // which the resolver handles before its scheme table.
    const candidates = () => [...readLocatorSchemes(), 'file', 'zz', 'ZZ'];

    it('known to the resolver equals dispatched by read, minus machine', () => {
      const known = new Set(
        candidates().filter(
          (scheme) =>
            scheme !== 'machine' &&
            resolveMachinePath(`${scheme}://x`, LOCATOR_CONTEXT).kind ===
              'scheme',
        ),
      );

      const dispatched = new Set(
        readLocatorSchemes().filter((scheme) => scheme !== 'machine'),
      );

      expect(known).toEqual(dispatched);
    });

    it('pins a row for every dispatched scheme and the fake one', () => {
      const pinned = new Set<string | undefined>();

      for (const [input] of PROJECTION_ROWS)
        pinned.add(parsePathScheme(input)?.scheme);

      pinned.delete('file');
      pinned.delete(undefined);

      expect(pinned).toEqual(new Set([...readLocatorSchemes(), 'zz']));
    });
  });
});
