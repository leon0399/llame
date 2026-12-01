import { type ToolErrorResult } from './types';

export type PathUseHandle = {
  readonly useId: string;
  readonly ownerUserId: string;
  readonly machineName: string;
  readonly machineInstanceId: string;
  readonly ack: {
    readonly epoch: string;
    readonly evidenceId: string;
  };
};

export type PathUseHandles = [PathUseHandle, PathUseHandle, PathUseHandle];

export type PathUseCapability = {
  readonly markUnknown: (input: {
    readonly ownerUserId: string;
    readonly useId: string;
  }) => Promise<void>;
  readonly settleConfirmed: (handle: PathUseHandle) => Promise<void>;
};

export type PathUseFailure = {
  readonly status: 'failed';
  readonly result: ToolErrorResult;
};

export async function admitThreePathUses<T extends PathUseHandle>(
  capability: PathUseCapability,
  admit: (address: string, fileOperation: boolean) => Promise<T>,
  addresses: {
    readonly source: string;
    readonly copySource: string;
    readonly destination: string;
  },
): Promise<[T, T, T] | PathUseFailure> {
  const source = await admitPathUse(admit, addresses.source, false);

  if ('status' in source) return source;

  const copySource = await admitPathUse(admit, addresses.copySource, false);

  if ('status' in copySource) {
    await settlePathUses(capability, [source], false);

    return copySource;
  }

  const destination = await admitPathUse(admit, addresses.destination, true);

  if ('status' in destination) {
    await settlePathUses(capability, [source, copySource], false);

    return destination;
  }

  return [source, copySource, destination];
}

export async function settlePathUses(
  capability: PathUseCapability,
  handles: ReadonlyArray<PathUseHandle>,
  unknown: boolean,
): Promise<void> {
  for (const handle of handles) {
    if (unknown) {
      await capability
        .markUnknown({ ownerUserId: handle.ownerUserId, useId: handle.useId })
        .catch(() => undefined);
      continue;
    }

    try {
      await capability.settleConfirmed(handle);
    } catch {
      await capability
        .markUnknown({ ownerUserId: handle.ownerUserId, useId: handle.useId })
        .catch(() => undefined);
    }
  }
}

export async function admitPathUse<T extends PathUseHandle>(
  admit: (address: string, fileOperation: boolean) => Promise<T>,
  address: string,
  fileOperation: boolean,
): Promise<T | PathUseFailure> {
  try {
    return await admit(address, fileOperation);
  } catch {
    return {
      status: 'failed',
      result: {
        status: 'error',
        type: 'executor_unavailable',
        message: 'Execution-path admission is unavailable.',
      },
    };
  }
}
