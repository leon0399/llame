/**
 * The `machine://` branch of the native file tools: reads, both listing forms,
 * and the mutations. Every target runs through `MachineConnector`, this
 * process's own Machine included: design D8 makes the host an ordinary
 * Machine, so its daemon enforces the registered roots and there is no
 * in-process file branch left to fall back on. Every reported path is a
 * canonical Machine locator, so a host path never crosses back to the model,
 * and a file operation never binds the Run to a worker (design D15).
 */

import { type JsonValue, type PathEntry } from '@workspace/machine-protocol';
import {
  formatMachineLocator,
  machinePrefix,
  parseMachineLocator,
  type MachineLocator,
} from '../machines/machine-locator';
import { readPathsListResult } from '../machines/machine-results';
import { type MachineRequestEnvelope } from '../machines/machine-session';
import { type MachineConnector } from '../machines/machine-connector.service';
import {
  boundMachinePaths,
  MACHINE_ROOTS_LIMIT,
} from '../machines/machines-status';
import {
  MACHINE_FILE_BUDGET_MS,
  machineBudgetMs,
  machineCallEnvelope,
  machineConnector,
  machineNotFoundResult,
  machineReadResult,
  machineUnusableResult,
  runMachineMutation,
  withNativePathUse,
} from './machine-call';
import { configuredMachines, listingResult } from './machine-listing';
import { type ToolContext, type ToolResult } from './types';
import {
  editFile,
  createFile,
  replaceFile,
} from '@workspace/native-file-tools';
import { readMachinePath } from './machine-file-reads';
import {
  canonicalizeMachineResult,
  hideMalformedMachineFileSpelling,
  machinePathLocator,
  readFsMutateResult,
  type MachinePath,
} from './machine-file-results';

/** The three native calls a Machine locator can address. */
export type MachineFileCall =
  | { readonly operation: 'read'; readonly input: { readonly path: string } }
  | {
      readonly operation: 'edit';
      readonly input: {
        readonly path: string;
        readonly oldText: string;
        readonly newText: string;
      };
    }
  | {
      readonly operation: 'write';
      readonly input: {
        readonly path: string;
        readonly content: string;
        readonly replace?: boolean;
      };
    };

/**
 * One native call whose path is a `machine://` locator. `submitted` is the
 * text the model wrote, which is the key an image read is held under; the
 * locator itself is split into its Machine name, absolute path, and selector.
 */
export function executeMachineNative(
  context: ToolContext,
  call: MachineFileCall,
  submitted: string,
): Promise<ToolResult> {
  const connector = machineConnector(context);

  if (connector === undefined) return Promise.resolve(unknownSchemeResult());
  const locator = parseMachineLocator(call.input.path);

  if (locator.kind === 'invalid')
    return Promise.resolve({
      status: 'error',
      type: 'invalid_path',
      message: locator.message,
    });

  if (locator.kind !== 'path')
    return call.operation === 'read'
      ? machineListing(context, locator)
      : Promise.resolve(listingMutationResult());

  if (call.operation !== 'read' && locator.selector !== undefined)
    return Promise.resolve(selectorOnMutationResult());

  return call.operation === 'read'
    ? readMachinePath(context, connector, locator, submitted)
    : mutateMachinePath(context, call, locator);
}

/** The same call with one path replaced; the caller decided it differs. */
export function rewriteNativeCallPath(
  call: MachineFileCall,
  path: string,
): MachineFileCall {
  if (call.operation === 'read') return { operation: 'read', input: { path } };

  if (call.operation === 'edit')
    return { operation: 'edit', input: { ...call.input, path } };

  return { operation: 'write', input: { ...call.input, path } };
}

type HostMutationCall = Exclude<
  MachineFileCall,
  { readonly operation: 'read' }
>;

let nativeMutations: Promise<void> = Promise.resolve();

/** One Knowledge mutation at a time, so aliases of the same file cannot
 *  interleave. Machine mutations are serialized by their connector. */
export function serializeNativeMutation(
  operation: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const pending = nativeMutations.then(operation);

  nativeMutations = pending.then(
    () => undefined,
    () => undefined,
  );

  return pending;
}

/** The resolved host path is the argument, so a Knowledge mutation is the
 *  same call whatever locator named the target. */
export function performMutation(
  call: HostMutationCall,
  hostPath: string,
  runtime: {
    signal?: AbortSignal;
    displayPath?: string;
    reserveCodeUnits?: number;
  },
): Promise<ToolResult> {
  const options = {
    displayPath: runtime.displayPath,
    reserveCodeUnits: runtime.reserveCodeUnits,
  };

  if (call.operation === 'edit')
    return editFile({ ...call.input, path: hostPath }, runtime.signal, options);
  const input = { path: hostPath, content: call.input.content };

  return call.input.replace === true
    ? replaceFile(input, runtime.signal, options)
    : createFile(input, runtime.signal, options);
}

function unknownSchemeResult(): ToolResult {
  return {
    status: 'error',
    type: 'invalid_path',
    message: 'This path scheme is not available.',
  };
}

function listingMutationResult(): ToolResult {
  return {
    status: 'error',
    type: 'unsupported_operation',
    message: 'A Machine listing is read-only; edit and write cannot target it.',
  };
}

function selectorOnMutationResult(): ToolResult {
  return {
    status: 'error',
    type: 'invalid_selector',
    message: 'A line selector cannot be used with edit or write.',
  };
}

/**
 * A bare `machine://` lists every configured Machine with its status, and
 * `machine://<name>` lists that Machine's registered roots. Both are reads:
 * the mutation forms are refused before any request.
 */
function machineListing(
  context: ToolContext,
  locator: Extract<MachineLocator, { kind: 'list' | 'roots' }>,
): Promise<ToolResult> {
  const connector = machineConnector(context);

  if (connector === undefined) return Promise.resolve(unknownSchemeResult());

  if (locator.kind === 'list') return configuredMachines(context, connector);

  if (!connector.isConfigured(locator.name))
    return Promise.resolve(machineNotFoundResult(locator.name));
  const name = locator.name;

  return machineReadResult(name, async () => {
    const raw = await connector.request(
      name,
      'paths.list',
      {
        envelope: machineCallEnvelope(
          context,
          machineBudgetMs(context, MACHINE_FILE_BUDGET_MS),
        ),
      },
      { signal: context.abortSignal },
    );

    const result = readPathsListResult(raw);

    if (result === undefined) return machineUnusableResult(name);

    const lines = registeredPathLines(name, result.paths);

    return listingResult(
      machinePrefix(name),
      lines.length === 0 ? ['(no registered paths)'] : lines,
    );
  });
}

/** Bound and render registered entries without reordering their scopes. */
function registeredPathLines(
  name: string,
  entries: ReadonlyArray<PathEntry>,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const lines: Array<string> = [];

  for (const entry of entries) {
    if (lines.length >= MACHINE_ROOTS_LIMIT) break;
    const path = boundMachinePaths([entry.path])[0];

    if (path === undefined) continue;
    const key = JSON.stringify([path, entry.recursive]);

    if (seen.has(key)) continue;
    seen.add(key);

    const locator =
      formatMachineLocator(name, path) ?? `${machinePrefix(name)}${path}`;

    const suffix = entry.recursive && !path.endsWith('/') ? '/' : '';
    lines.push(`- ${locator}${suffix}`);
  }

  return lines;
}

async function mutateMachinePath(
  context: ToolContext,
  call: Exclude<MachineFileCall, { operation: 'read' }>,
  machine: MachinePath,
): Promise<ToolResult> {
  const connector = machineConnector(context);

  if (connector === undefined) return unknownSchemeResult();

  if (!connector.isConfigured(machine.name))
    return machineNotFoundResult(machine.name);

  const envelope = machineCallEnvelope(
    context,
    machineBudgetMs(context, MACHINE_FILE_BUDGET_MS),
  );

  const request = { machine, envelope };

  const result = await withNativePathUse(
    context,
    {
      machineName: machine.name,
      canonicalPath: machine.path,
      fileOperation: true,
    },
    (handle) =>
      runMachineMutation(
        context,
        {
          name: machine.name,
          operation: call.operation,
          locator: machinePathLocator(machine),
        },
        () =>
          performMachineMutation(context, connector, call, {
            ...request,
            executionPathAck: handle?.ack,
          }),
      ),
    (result) =>
      result.status === 'error' &&
      (result.type === 'outcome_unknown' ||
        result.type === 'machine_unavailable'),
  );

  return hideMalformedMachineFileSpelling(machine.path, result);
}

async function performMachineMutation(
  context: ToolContext,
  connector: MachineConnector,
  call: Exclude<MachineFileCall, { operation: 'read' }>,
  request: MachineMutationRequest,
): Promise<ToolResult> {
  const { machine } = request;
  const raw = await requestMachineMutation(context, connector, call, request);

  const result = readFsMutateResult(
    raw,
    call.operation === 'edit' ? call.input : undefined,
    call.operation === 'edit'
      ? 'edit'
      : call.input.replace === true
        ? 'replace'
        : 'create',
  );

  if (result === undefined) return machineUnusableResult(machine.name);

  return canonicalizeMachineResult(
    machine,
    hideMalformedMachineFileSpelling(machine.path, result),
  );
}

/** The addressing and budget one Machine mutation request carries. */
type MachineMutationRequest = {
  readonly machine: MachinePath;
  readonly envelope: MachineRequestEnvelope;
  readonly executionPathAck?: {
    readonly epoch: string;
    readonly evidenceId: string;
  };
};

/** One `fs.edit` or `fs.write` request, whichever the machine call asked for. */
function requestMachineMutation(
  context: ToolContext,
  connector: MachineConnector,
  call: Exclude<MachineFileCall, { operation: 'read' }>,
  request: MachineMutationRequest,
): Promise<JsonValue> {
  const { machine, envelope } = request;
  const options = { displayPrefix: machinePrefix(machine.name) };
  const ack = request.executionPathAck;

  return call.operation === 'edit'
    ? connector.request(
        machine.name,
        'fs.edit',
        {
          envelope,
          path: machine.path,
          options,
          ...(ack !== undefined && { executionPathAck: ack }),
          oldText: call.input.oldText,
          newText: call.input.newText,
        },
        { signal: context.abortSignal },
      )
    : connector.request(
        machine.name,
        'fs.write',
        {
          envelope,
          path: machine.path,
          options,
          ...(ack !== undefined && { executionPathAck: ack }),
          content: call.input.content,
          ...(call.input.replace === true && { replace: true }),
        },
        { signal: context.abortSignal },
      );
}
