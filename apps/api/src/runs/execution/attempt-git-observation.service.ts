import { Inject, Injectable, Optional } from '@nestjs/common';
import { type TurnGit } from '../turn-git';
import { type WorkspaceRootCell } from '../../machines/workspace-path';
import {
  type InRunContextProducer,
  type InRunGitWorld,
} from '../in-run-context-items';
import { GitSnapshotService } from '../../git-state/git-snapshot.service';
import { observeWorkspaceRoot } from '../../git-state/git-observe-root';
import { type GitObservation } from '../../git-state/git-state-view';
import { modelGitAdmission } from '../../git-state/model-git-admission';
import { type PermissionMode } from '../../db/schema/permission-mode';
import { previewToolPermission } from '../../tools/runner';
import { nativeReadTool } from '../../tools/native-files';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { AttemptSystemReads } from './attempt-system-reads.service';
import { ExecutorGit } from '../../machines/executor-git.service';
import { GIT_CONTEXT_PRODUCER } from '../../git-state/git-context-producer';
import type {
  ExecuteRunInput,
  InstanceConfigWithIdentity,
  WorkspacePreparation,
} from '../run-execution.service';

@Injectable()
export class AttemptGitObservation {
  constructor(
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    private readonly systemReads: AttemptSystemReads,
    @Optional()
    @Inject(ExecutorGit)
    private readonly executorGit?: ExecutorGit,
    // Tells the bound repository's git state; a worker without them tells none.
    @Optional()
    @Inject(GIT_CONTEXT_PRODUCER)
    private readonly gitProducer?: InRunContextProducer,
    @Optional()
    @Inject(GitSnapshotService)
    private readonly gitSnapshots?: Pick<GitSnapshotService, 'observe'>,
  ) {}

  /** What the `git` producer observes an in-Run entry with; none without the service. */
  gitWorld(
    input: ExecuteRunInput,
    turnGit: TurnGit,
    workspaceRoot: WorkspaceRootCell,
    admitsRead: (path: string) => boolean,
  ): InRunGitWorld | undefined {
    const snapshots = this.gitSnapshots;

    if (snapshots === undefined) return undefined;

    return {
      observe: (root) =>
        this.observeGit(snapshots, admitsRead, {
          root,
          signal: input.abortSignal,
        }),
      currentRoot: () => workspaceRoot.current(),
      toldText: turnGit.part?.data.text ?? turnGit.toldText,
    };
  }

  /** One git observation under the model's admission: `read` allowlisted and admitted. */
  private observeGit(
    snapshots: Pick<GitSnapshotService, 'observe'>,
    admitsRead: (path: string) => boolean,
    input: Omit<Parameters<typeof observeWorkspaceRoot>[1], 'admit'>,
  ): Promise<GitObservation> {
    const readAllowlisted =
      this.instanceConfig.config.tools.allowed.includes('read');

    return observeWorkspaceRoot(
      { snapshots, executors: this.executorGit, readAllowlisted },
      {
        ...input,
        admit: modelGitAdmission({ readAllowlisted, admitsRead }),
      },
    );
  }

  /**
   * Starts the attempt's one git observation for a bound Chat; none for an
   * unbound one. It never rejects. An unreachable Machine answers without a
   * request, from the attempt's own reachability verdict.
   */
  startGitObservation(
    input: ExecuteRunInput,
    nativeDeliverySequence: number,
    preparation: WorkspacePreparation,
    workspaceRoot: WorkspaceRootCell,
    effectivePermissionMode: PermissionMode,
    attemptId: string,
  ): Promise<GitObservation> | undefined {
    const { root, machine } = preparation;
    const snapshots = this.gitSnapshots;

    if (this.gitProducer === undefined || snapshots === undefined) return;

    if (root === undefined) return;

    const toolContext = this.systemReads.buildSystemReadContext(
      input,
      nativeDeliverySequence,
      workspaceRoot,
      effectivePermissionMode,
      attemptId,
    );

    return this.observeGit(
      snapshots,
      (path) => previewToolPermission(nativeReadTool, { path }, toolContext),
      {
        root,
        ...(machine !== undefined && {
          reachable: () => Promise.resolve(machine.available),
        }),
        signal: input.abortSignal,
      },
    );
  }
}
