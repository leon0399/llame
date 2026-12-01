import {
  admitPathUse,
  admitThreePathUses,
  type PathUseCapability,
  type PathUseFailure,
  type PathUseHandle,
} from './workspace-worktree-path-uses';

export function admitNativeWorktreeUses<T extends PathUseHandle>(
  capability: PathUseCapability,
  admit: (address: string, fileOperation: boolean) => Promise<T>,
  addresses: {
    readonly source: string;
    readonly copySource: string;
    readonly destination: string;
  },
): Promise<[T, T, T] | PathUseFailure> {
  return admitThreePathUses(capability, admit, addresses);
}

export function admitNativeRootUse<T extends PathUseHandle>(
  admit: (() => Promise<T>) | undefined,
): Promise<T | PathUseFailure> {
  if (admit === undefined)
    return Promise.resolve({
      status: 'failed',
      result: {
        status: 'error',
        type: 'executor_unavailable',
        message: 'Execution-path admission is unavailable.',
      },
    });

  return admitPathUse(() => admit(), '', false);
}

export function admitNativeRunRootUse<T extends PathUseHandle>(
  capability:
    | (PathUseCapability & {
        readonly admit: (input: {
          readonly ownerUserId: string;
          readonly chatId: string;
          readonly runId: string;
          readonly source: { readonly kind: 'run_root' };
          readonly machineName: string;
          readonly canonicalPath: string;
          readonly fileOperation: boolean;
        }) => Promise<T>;
      })
    | undefined,
  input: {
    readonly ownerUserId: string;
    readonly chatId: string;
    readonly runId: string;
    readonly machineName: string;
    readonly canonicalPath: string;
  },
): Promise<T | PathUseFailure> {
  if (capability === undefined)
    return Promise.resolve({
      status: 'failed',
      result: {
        status: 'error',
        type: 'executor_unavailable',
        message: 'Execution-path admission is unavailable.',
      },
    });

  return admitNativeRootUse(() =>
    capability.admit({
      ...input,
      source: { kind: 'run_root' },
      fileOperation: false,
    }),
  );
}

type NativePathAdmissionInput = {
  readonly ownerUserId: string;
  readonly chatId: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly machineName: string;
  readonly canonicalPath: (address: string) => string;
};

export function admitNativeAttemptWorktreeUses<T extends PathUseHandle>(
  capability:
    | (PathUseCapability & {
        readonly admit: (input: {
          readonly ownerUserId: string;
          readonly chatId: string;
          readonly runId: string;
          readonly source: {
            readonly kind: 'native_attempt';
            readonly toolCallId: string;
          };
          readonly machineName: string;
          readonly canonicalPath: string;
          readonly fileOperation: boolean;
        }) => Promise<T>;
      })
    | undefined,
  input: NativePathAdmissionInput,
  addresses: {
    readonly source: string;
    readonly copySource: string;
    readonly destination: string;
  },
): Promise<[T, T, T] | PathUseFailure> {
  if (capability === undefined)
    return Promise.resolve({
      status: 'failed',
      result: {
        status: 'error',
        type: 'executor_unavailable',
        message: 'Execution-path admission is unavailable.',
      },
    });

  return admitNativeWorktreeUses(
    capability,
    (address, fileOperation) =>
      capability.admit({
        ...input,
        source: { kind: 'native_attempt', toolCallId: input.toolCallId },
        canonicalPath: input.canonicalPath(address),
        fileOperation,
      }),
    addresses,
  );
}

export type { PathUseHandles } from './workspace-worktree-path-uses';
