import { parseMachineLocator } from '../machines/machine-locator';
import { machineCanonical } from '../machines/executor-git-machine';
import { type MachineConnector } from '../machines/machine-connector.service';
import { type BashMachineTarget } from '../tools/bash-target';

export async function resolveMachineCwd(
  connector: Pick<MachineConnector, 'executionPathsClient' | 'request'>,
  machine: BashMachineTarget,
): Promise<{ readonly path: string; readonly locator: string }> {
  let submitted = machine.path;

  if (submitted === undefined) {
    const control = await connector.executionPathsClient(machine.name);
    const paths = await control.client.listPaths({}, control.callOptions());
    submitted = paths.paths.find((entry) => entry.recursive)?.path;
  }

  if (submitted === undefined)
    throw new Error('The Machine has no registered recursive cwd root.');

  const locator = await machineCanonical(connector, machine.name, submitted);

  const parsed = parseMachineLocator(locator);

  if (parsed.kind !== 'path')
    throw new Error('The Machine returned an unusable canonical cwd.');

  return { path: parsed.path, locator };
}
