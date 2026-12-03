import { type Tool } from './types';

/**
 * What native `edit` and `write` share: the path is a Workspace locator, and
 * an unproven outcome stops the Run, because the mutation may have happened
 * and is never repeated.
 */
export const NATIVE_MUTATION_TRAITS = {
  resolvesPathFromWorkspace: true,
  stopsRunOnUnknownOutcome: true,
  unknownOutcomeMessage:
    'The host command or mutation did not settle before interruption. Do not repeat it automatically.',
} satisfies Partial<Tool>;
