import {
  composeAttemptProducers,
  type InRunAttempt,
  type InRunAttemptProducer,
  type InRunContextProducer,
} from '../in-run-context-items';
import type { MachineConnector } from '../../machines/machine-connector.service';
import type { WorkspaceRootCell } from '../../machines/workspace-path';
import type { ReadPage } from '../../instructions/instruction-files';
import type {
  ExecuteRunInput,
  TurnInstructions,
} from '../run-execution.service';
import type { TurnGit } from '../context/turn-git';
import type { AttemptGitObservation } from './attempt-git-observation.service';
import type { AttemptInstructionFiles } from './attempt-instruction-files.service';

/** The producers and readers one attempt's in-Run context draws on. */
export interface InRunProducerServices {
  readonly instructionFiles: Pick<
    AttemptInstructionFiles,
    'knowledgeInstructionWorld'
  >;
  readonly gitObservation: Pick<AttemptGitObservation, 'gitWorld'>;
  readonly machines?: Pick<MachineConnector, 'localMachine' | 'defaultMachine'>;
  readonly gitProducer?: InRunContextProducer;
  readonly inRunProducer?: InRunContextProducer;
}

function inRunMachines(
  machines: InRunProducerServices['machines'],
): Pick<InRunAttempt, 'localMachine' | 'defaultMachine'> {
  const localMachine = machines?.localMachine();
  const defaultMachine = machines?.defaultMachine();

  return {
    ...(localMachine !== undefined && { localMachine }),
    ...(defaultMachine !== undefined && { defaultMachine }),
  };
}

/** What one attempt contributes to its in-Run producers' state. */
export interface InRunAttemptArgs {
  readonly input: ExecuteRunInput;
  readonly turn: TurnInstructions;
  readonly turnGit: TurnGit;
  readonly workspaceRoot: WorkspaceRootCell;
  readonly readPage: ReadPage;
  readonly admitsRead: (path: string) => boolean;
}

/**
 * The configured in-Run producer's state for one attempt, if any producer is
 * registered. Each world gets its own reader: the host chain only with a
 * native executor, the Space chain only with a configured Knowledge root, so
 * a trigger whose world this Run may not load is ignored before anything is
 * probed (spec: Read not allowlisted).
 */
export function beginInRunAttempt(
  services: InRunProducerServices,
  args: InRunAttemptArgs,
): InRunAttemptProducer | undefined {
  const { input, turn, turnGit, workspaceRoot, readPage, admitsRead } = args;

  const attempt: InRunAttempt = {
    runId: input.runId,
    chatId: input.chatId,
    userId: input.userId,
    // The accepted-turn load's keys count as disclosed: a file it staged
    // must not reload on the attempt's first in-Run trigger.
    seenKeys: turn.seenCanonicalPaths,
    admitsRead,
    knowledge: services.instructionFiles.knowledgeInstructionWorld(
      input,
      readPage,
    ),
    machines: turn.machines,
    ...inRunMachines(services.machines),
    abortSignal: input.abortSignal,
    git: services.gitObservation.gitWorld(
      input,
      turnGit,
      workspaceRoot,
      admitsRead,
    ),
  };

  // The rail's order: the git item of one step precedes its instructions.
  return composeAttemptProducers([
    services.gitProducer?.beginAttempt(attempt),
    services.inRunProducer?.beginAttempt(attempt),
  ]);
}
