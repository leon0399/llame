/**
 * The skill catalog one attempt reads through, and the skill-catalog decision
 * resolved from it. Every case drives the class through its public interface
 * with fake collaborators: the operator catalog is a fake port, and the
 * Machine is a connector whose only answer is that it cannot be reached, which
 * is enough to make Machine preparation store an (empty) snapshot for the
 * attempt without any I/O.
 */

import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Chat } from '../../db/schema';
import { BUILT_IN_DEFAULTS } from '../../instance-config/stead-config-defaults';
import type { MachineConnector } from '../../machines/machine-connector.service';
import type { SystemModelCatalogEntry } from '../../models/model-catalog';
import type {
  SkillCatalogEntry,
  SkillCatalogPort,
} from '../../skills/skill-catalog';
import { asDouble } from '../../testing/support';
import type { ToolContext } from '../../tools/types';
import type {
  ExecuteRunInput,
  InstanceConfigWithIdentity,
} from '../run-execution.service';
import { AttemptSkillCatalogs } from './attempt-skill-catalogs.service';
import { bindOwnerRunner } from '../../db/tenant-db.service';

const ROOT = 'machine://devl/srv/app';
const ATTEMPT = 'attempt-a';
const OTHER_ATTEMPT = 'attempt-b';
const OPERATOR_SOURCE = '/opt/skills';
const now = new Date('2026-12-01T00:00:00.000Z');

const skillEntry = (name: string): SkillCatalogEntry => ({
  name,
  description: `${name} description`,
  proactive: true,
  sourceDirectory: OPERATOR_SOURCE,
  skillDirectory: `${OPERATOR_SOURCE}/${name}`,
  available: true,
  diagnostics: [],
});

type RecordingCatalog = {
  readonly port: SkillCatalogPort;
  /** The extra sources each read of this catalog named. */
  readonly reads: Array<ReadonlyArray<string> | undefined>;
};

/** A readable catalog advertising these packages, which records its reads. */
function catalogAdvertising(names: ReadonlyArray<string>): RecordingCatalog {
  const reads: RecordingCatalog['reads'] = [];

  return {
    reads,
    port: {
      getSnapshot: (extraSources) => {
        reads.push(extraSources);

        return {
          available: true,
          directories: [OPERATOR_SOURCE],
          entries: names.map(skillEntry),
          diagnostics: [],
        };
      },
    },
  };
}

/** A catalog whose discovery could not run, with the reason it reports. */
function unreadableCatalog(diagnostic: string): SkillCatalogPort {
  return {
    getSnapshot: () => ({
      available: false,
      directories: [OPERATOR_SOURCE],
      entries: [],
      diagnostics: [diagnostic],
    }),
  };
}

function instanceConfigWith(
  allowed: ReadonlyArray<string>,
  directories: ReadonlyArray<string>,
): InstanceConfigWithIdentity {
  return {
    config: {
      ...BUILT_IN_DEFAULTS,
      tools: { ...BUILT_IN_DEFAULTS.tools, allowed: [...allowed] },
      skills: { ...BUILT_IN_DEFAULTS.skills, directories: [...directories] },
    },
  };
}

function serviceFor(
  operator: SkillCatalogPort,
  allowed: ReadonlyArray<string> = ['read'],
  directories: ReadonlyArray<string> = [],
  connector?: MachineConnector,
): AttemptSkillCatalogs {
  return new AttemptSkillCatalogs(
    instanceConfigWith(allowed, directories),
    operator,
    connector,
  );
}

/** A Machine that cannot be reached: every request fails, after `gate`. */
function unreachableMachine(gate: Promise<void>): MachineConnector {
  return asDouble<MachineConnector>({
    request: async () => {
      await gate;
      throw new Error('Machine unreachable');
    },
  });
}

function contextWith(
  skillCatalog: SkillCatalogPort,
  attemptId: string,
): ToolContext {
  return {
    userId: 'owner',
    chatId: 'chat',
    configuredCredentials: [],
    ownerDb: bindOwnerRunner(
      { runAs: () => Promise.reject(new Error('no database')) },
      'owner',
    ),
    skillCatalog,
    attemptId,
  };
}

const chat: Chat = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  ownerUserId: 'user-1',
  title: null,
  visibility: 'private',
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  modelSelection: null,
  projectId: null,
  skillCatalogBaseline: null,
  skillCatalogRebakedFrom: null,
  skillCatalogTold: null,
  workspaceRoot: null,
  workspaceExecutorId: null,
  workspaceGeneration: 0,
  workspacePin: null,
  artifactSeq: 0,
  workspaceTold: null,
  workspaceToldFrom: null,
  workspaceToldAvailable: null,
  workspaceDetachReason: null,
};

const model: SystemModelCatalogEntry = {
  id: 'fake-model',
  source: 'system',
  contextWindowTokens: 128_000,
  input: ['text'],
  provider: 'fake',
  providerModelId: 'fake-model',
  systemPromptTemplate: 'Stable system prompt',
  systemPromptSource: 'project_default',
  referencesSkills: false,
};

function skillStateInput(workspaceRoot: string | undefined) {
  return {
    run: asDouble<ExecuteRunInput>({ runId: 'run-1' }),
    chat,
    model,
    attemptId: ATTEMPT,
    workspaceRoot,
    latestCheckpointId: null,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AttemptSkillCatalogs', () => {
  describe('skillCatalogFor', () => {
    it('reads the operator catalog when no Workspace root is bound', () => {
      const operator = catalogAdvertising([]).port;
      const service = serviceFor(operator);

      service.machineSkillCatalogs.set(ROOT, {
        attemptId: ATTEMPT,
        catalog: catalogAdvertising(['deploy']).port,
      });

      expect(service.skillCatalogFor(undefined, ATTEMPT)).toBe(operator);
    });

    it('reads the snapshot this attempt took for the bound root', () => {
      const snapshot = catalogAdvertising(['deploy']).port;
      const service = serviceFor(catalogAdvertising([]).port);

      service.machineSkillCatalogs.set(ROOT, {
        attemptId: ATTEMPT,
        catalog: snapshot,
      });

      expect(service.skillCatalogFor(ROOT, ATTEMPT)).toBe(snapshot);
    });

    it("treats another attempt's snapshot for the root as a miss", () => {
      const operator = catalogAdvertising([]).port;
      const service = serviceFor(operator);

      service.machineSkillCatalogs.set(ROOT, {
        attemptId: OTHER_ATTEMPT,
        catalog: catalogAdvertising(['deploy']).port,
      });

      expect(service.skillCatalogFor(ROOT, ATTEMPT)).toBe(operator);
    });

    it('falls back to the operator catalog for a root nothing snapshotted', () => {
      const operator = catalogAdvertising([]).port;

      expect(serviceFor(operator).skillCatalogFor(ROOT, ATTEMPT)).toBe(
        operator,
      );
    });
  });

  describe('entrySkillCatalog', () => {
    it('reuses the snapshot this attempt already took and installs it on the context', async () => {
      const operator = catalogAdvertising([]).port;
      const snapshot = catalogAdvertising(['deploy']).port;
      const service = serviceFor(operator);
      const context = contextWith(operator, ATTEMPT);

      service.machineSkillCatalogs.set(ROOT, {
        attemptId: ATTEMPT,
        catalog: snapshot,
      });

      await expect(
        service.entrySkillCatalog(context, ROOT, undefined),
      ).resolves.toBe(snapshot);
      expect(context.skillCatalog).toBe(snapshot);
    });

    it('reads no Workspace source for a Run without the read tool, even from a snapshot it took', async () => {
      const operator = catalogAdvertising([]).port;
      const service = serviceFor(operator, ['bash']);
      const context = contextWith(operator, ATTEMPT);

      service.machineSkillCatalogs.set(ROOT, {
        attemptId: ATTEMPT,
        catalog: catalogAdvertising(['deploy']).port,
      });

      await expect(
        service.entrySkillCatalog(context, ROOT, undefined),
      ).resolves.toBe(operator);
      expect(context.skillCatalog).toBe(operator);
    });

    it('takes a Machine snapshot on a miss and adopts it for the attempt', async () => {
      const operator = catalogAdvertising([]).port;

      const service = serviceFor(
        operator,
        ['read'],
        [],
        unreachableMachine(Promise.resolve()),
      );

      const context = contextWith(operator, ATTEMPT);
      const catalog = await service.entrySkillCatalog(context, ROOT, undefined);
      const stored = service.machineSkillCatalogs.get(ROOT);

      expect(stored?.attemptId).toBe(ATTEMPT);
      expect(catalog).toBe(stored?.catalog);
      expect(context.skillCatalog).toBe(stored?.catalog);
    });

    it('does not adopt a snapshot a concurrent attempt took for the same root', async () => {
      const operator = catalogAdvertising([]).port;
      const gate = Promise.withResolvers<void>();

      const service = serviceFor(
        operator,
        ['read'],
        [],
        unreachableMachine(gate.promise),
      );

      const first = contextWith(operator, ATTEMPT);
      const second = contextWith(operator, OTHER_ATTEMPT);
      // Both preparations are in flight when the Machine answers, so the
      // second one's snapshot lands before the first one reads it back.
      const firstCatalog = service.entrySkillCatalog(first, ROOT, undefined);
      const secondCatalog = service.entrySkillCatalog(second, ROOT, undefined);

      gate.resolve();

      await expect(firstCatalog).resolves.toBeUndefined();
      expect(first.skillCatalog).toBe(operator);

      const stored = service.machineSkillCatalogs.get(ROOT);

      expect(stored?.attemptId).toBe(OTHER_ATTEMPT);
      await expect(secondCatalog).resolves.toBe(stored?.catalog);
      expect(second.skillCatalog).toBe(stored?.catalog);
    });
  });

  describe('resolveSkillTurnState', () => {
    it("reads the bound Workspace's three skill sources through the attempt's own snapshot", () => {
      const operator = catalogAdvertising(['operator-only']);
      const workspace = catalogAdvertising(['deploy']);
      const service = serviceFor(operator.port);

      service.machineSkillCatalogs.set(ROOT, {
        attemptId: ATTEMPT,
        catalog: workspace.port,
      });

      const state = service.resolveSkillTurnState(skillStateInput(ROOT));

      expect(workspace.reads).toEqual([
        [
          'machine://devl/srv/app/.claude/skills',
          'machine://devl/srv/app/.agents/skills',
          'machine://devl/srv/app/.stead/skills',
        ],
      ]);
      expect(operator.reads).toEqual([]);
      expect(state.baseline?.entries.map((entry) => entry.name)).toEqual([
        'deploy',
      ]);
    });

    it('advertises nothing for an instance with no skill source and no Workspace', () => {
      const operator = catalogAdvertising(['deploy']);
      const service = serviceFor(operator.port);

      expect(service.resolveSkillTurnState(skillStateInput(undefined))).toEqual(
        { baseline: undefined, notice: undefined },
      );
      expect(operator.reads).toEqual([]);
    });

    it('logs an unreadable operator catalog for the operator without its source path', () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockReturnValue();

      const service = serviceFor(
        unreadableCatalog(`The skill source ${OPERATOR_SOURCE} is unreadable.`),
        ['read'],
        [OPERATOR_SOURCE],
      );

      const state = service.resolveSkillTurnState(skillStateInput(undefined));

      expect(state).toEqual({ baseline: undefined, notice: undefined });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'skill_catalog_unavailable: The skill source <skill source> is unreadable.',
      );
    });
  });
});
