import type { HelloResult } from '@workspace/machine-protocol';

export type HandshakeInfo = {
  readonly protocolVersion: number;
  readonly release: string;
  readonly instanceId: string;
  readonly buildId: string;
  readonly facts?: {
    readonly os?: string;
    readonly arch?: string;
    readonly kernel?: string;
    readonly cpuCount?: number;
    readonly memoryBytes?: bigint;
  };
};

export type HandshakePathInfo = {
  readonly paths: ReadonlyArray<{
    readonly path: string;
    readonly filesystemBytes?: bigint;
    /** True for a directory root, which admits its tree and bounds a walk. */
    readonly recursive: boolean;
  }>;
};

export function createHelloResult(
  info: HandshakeInfo,
  pathInfo: HandshakePathInfo,
): HelloResult {
  const facts = info.facts;
  // Hello roots and status disks are directory anchors: an exact file address
  // is not a directory and never bounds a tree walk.
  const roots = pathInfo.paths.filter((entry) => entry.recursive === true);

  return {
    protocolVersion: Number(info.protocolVersion),
    daemonVersion: info.release,
    roots: roots.map((root) => root.path),
    instanceId: info.instanceId,
    buildId: info.buildId,
    facts: {
      os: facts?.os ?? '',
      arch: facts?.arch ?? '',
      kernel: facts?.kernel ?? '',
      cpuCount: facts?.cpuCount ?? 0,
      totalMemoryBytes: Number(facts?.memoryBytes ?? 0n),
      rootDisks: roots.map((root) => ({
        root: root.path,
        totalBytes:
          root.filesystemBytes === undefined
            ? null
            : Number(root.filesystemBytes),
      })),
    },
  };
}
