import type {
  MachineMethodParams,
  MachineMethodResults,
} from '@workspace/machine-protocol';

import type {
  MachineRequestOptions,
  MachineSession,
} from '../machine-session.js';

/**
 * `paths.list`: every address the Machine registered, in configuration order,
 * each with the scope it admits.
 */
async function pathsList(
  session: MachineSession,
  _params: MachineMethodParams['paths.list'],
  options?: MachineRequestOptions,
): Promise<MachineMethodResults['paths.list']> {
  try {
    const response = await session.clients.machine.listPaths(
      {},
      session.callOptions(options),
    );

    return {
      paths: response.paths.map((entry) => ({
        path: entry.path,
        recursive: entry.recursive,
      })),
      instructionFile: response.instructionFile ?? null,
    };
  } catch (error) {
    throw session.mapRefusal(error);
  }
}

export const machineHandlers = { 'paths.list': pathsList };
