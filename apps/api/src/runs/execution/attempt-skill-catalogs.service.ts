import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import {
  resolveTurnSkillState,
  type SkillTurnState,
} from '../../chats/skill-turn-state';
import type { Chat } from '../../db/schema';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { MachineConnector } from '../../machines/machine-connector.service';
import type { SystemModelCatalogEntry } from '../../models/model-catalog';
import {
  SkillCatalog,
  type SkillCatalogPort,
} from '../../skills/skill-catalog';
import { workspaceSkillSources } from '../../skills/workspace-skill-sources';
import type { ToolContext } from '../../tools/types';
import { machineWorkspaceRoot } from '../../machines/workspace-path';
import {
  prepareMachineSkills,
  type AttemptSkillCatalog,
} from '../context/machine-workspace';
import type {
  ExecuteRunInput,
  InstanceConfigWithIdentity,
} from '../run-execution.service';

@Injectable()
export class AttemptSkillCatalogs {
  private readonly logger = new Logger(AttemptSkillCatalogs.name);

  /**
   * The Machine Workspace skill catalogs taken this process last prepared,
   * keyed by the canonical Machine root. A catalog is a snapshot of one
   * Machine's skill sources at one attempt's preparation, so a later
   * preparation for the same root replaces it; the bound keeps one worker's
   * memory flat while several Chats run.
   */
  readonly machineSkillCatalogs = new Map<string, AttemptSkillCatalog>();

  constructor(
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    @Inject(SkillCatalog)
    private readonly skillCatalog: SkillCatalogPort,
    @Optional()
    @Inject(MachineConnector)
    private readonly machineConnector?: MachineConnector,
  ) {}

  /**
   * The skill catalog one attempt reads through: the operator catalog when no
   * Workspace is bound, and the Machine Workspace snapshot this attempt took
   * for a bound root, so a Machine package is discovered and read on the
   * Machine. A snapshot belongs to one attempt, so another attempt's entry for
   * the root is a miss; a root this process never snapshotted (a code path that
   * skipped preparation) falls back to the operator catalog, whose Machine
   * extra sources are simply unreadable and contribute nothing — a Machine path
   * is never read from the hub's own filesystem.
   */
  skillCatalogFor(
    root: string | undefined,
    attemptId: string | undefined,
  ): SkillCatalogPort {
    if (root === undefined || attemptId === undefined) return this.skillCatalog;
    const entry = this.machineSkillCatalogs.get(root);

    return entry !== undefined && entry.attemptId === attemptId
      ? entry.catalog
      : this.skillCatalog;
  }

  /**
   * The catalog a mid-Run Workspace entry reports from: the same preparation a
   * bound attempt runs, so the root's sources are read on its Machine under the
   * `read` gate and the per-root snapshot cache. A snapshot belongs to one
   * attempt, so the attempt refreshes a root another attempt snapshotted rather
   * than reporting stale packages; a root it already snapshotted is reused. The
   * attempt's own cell takes the catalog preparation installs, so the
   * `skill://` reads that follow the entry resolve the Workspace's packages. A
   * root with no Machine path, or a Machine that cannot snapshot it, leaves the
   * attempt's catalog as it is.
   */
  async entrySkillCatalog(
    context: ToolContext,
    root: string,
    signal: AbortSignal | undefined,
  ): Promise<SkillCatalogPort | undefined> {
    const attemptId = context.attemptId;
    const parsed = machineWorkspaceRoot(root);
    const connector = this.machineConnector;

    if (parsed === undefined || attemptId === undefined)
      return context.skillCatalog;

    // Activation is a `read`: a Run without it reads no Workspace source, even
    // when another attempt already snapshotted this root.
    if (!this.instanceConfig.config.tools.allowed.includes('read'))
      return context.skillCatalog;

    const cached = this.machineSkillCatalogs.get(root);

    if (cached !== undefined && cached.attemptId === attemptId) {
      Object.assign(context, { skillCatalog: cached.catalog });

      return cached.catalog;
    }

    if (connector === undefined) return context.skillCatalog;

    await prepareMachineSkills(this.machineSkillCatalogs, {
      connector,
      machineName: parsed.name,
      root,
      attemptId,
      signal,
      toolAllowlist: this.instanceConfig.config.tools.allowed,
      skillDirectories: this.instanceConfig.config.skills.directories,
    });

    const entry = this.machineSkillCatalogs.get(root);

    if (entry === undefined || entry.attemptId !== attemptId) return undefined;
    Object.assign(context, { skillCatalog: entry.catalog });

    return entry.catalog;
  }

  /**
   * This epoch's skill-catalog decision, from the deps the attempt's own
   * resolution and a checkpoint publication share: a checkpoint re-bakes the
   * epoch the next attempt is about to start, so both must resolve it from the
   * same catalog against the same marker.
   */
  resolveSkillTurnState(input: {
    run: ExecuteRunInput;
    chat: Chat;
    model: SystemModelCatalogEntry;
    attemptId: string;
    workspaceRoot: string | undefined;
    latestCheckpointId: string | null;
  }): SkillTurnState {
    return resolveTurnSkillState(
      {
        skillCatalog: this.skillCatalogFor(
          input.workspaceRoot,
          input.attemptId,
        ),
        skillDirectories: this.instanceConfig.config.skills.directories,
        ...(input.workspaceRoot !== undefined && {
          extraSources: workspaceSkillSources(input.workspaceRoot),
        }),
        // Operator-facing: an unreadable operator catalog is logged, never
        // shown to the model. Workspace-source failures are intentionally
        // isolated by SkillCatalog and produce no diagnostic.
        reportUnavailable: (diagnostics) =>
          this.logger.warn(
            `skill_catalog_unavailable: ${diagnostics.join(' ')}`,
          ),
      },
      {
        chat: input.chat,
        runId: input.run.runId,
        latestCheckpointId: input.latestCheckpointId,
        modelReferencesSkills: input.model.referencesSkills,
      },
    );
  }
}
