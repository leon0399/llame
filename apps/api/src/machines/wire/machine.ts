import type {
  MachineMethodParams,
  MachineMethodResults,
} from '@workspace/machine-protocol';

import type {
  MachineRequestOptions,
  MachineSession,
} from '../machine-session.js';

/**
 * `roots.list`: the Machine's registered paths, split by scope so every caller
 * reads only the kind it addresses.
 */
async function rootsList(
  session: MachineSession,
  _params: MachineMethodParams['roots.list'],
  options?: MachineRequestOptions,
): Promise<MachineMethodResults['roots.list']> {
  try {
    const response = await session.clients.machine.listRoots(
      {},
      session.callOptions(options),
    );

    const directoryRoots = response.roots.filter((root) => !root.exact);
    const exactEntries = response.roots.filter((root) => root.exact);

    return {
      roots: directoryRoots.map((root) => root.path),
      exactPaths: exactEntries.map((root) => root.path),
      instructionFile: response.instructionFile ?? null,
    };
  } catch (error) {
    throw session.mapRefusal(error);
  }
}

export const machineHandlers = { 'roots.list': rootsList };
