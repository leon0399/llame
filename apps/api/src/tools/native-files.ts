import { hostCapabilityTool } from './host-capability';
import { NATIVE_MUTATION_TRAITS } from './native-mutation-traits';
import { isString } from '@workspace/runtime-safety';
import { z } from 'zod';
import { loadPackagedToolDescription } from '../prompts/tool-descriptions';
import {
  parsePathScheme,
  renderEditText,
  renderReadText,
  renderWriteText,
} from '@workspace/native-file-tools';
import { type Tool, type ToolContext, type ToolResult } from './types';
import { resolveMachinePath } from '../machines/workspace-path';
import { executeWebRead } from './web-read/execute';
import { WEB_LOCATOR_IDENTITY } from './web-read/locator';
import { type LocatorIdentity } from '../locators/locator-spelling';
import {
  readerByScheme,
  unknownSchemeResult,
  type LocatorReader,
  type NativeCall,
} from './locator-reader';
import { executeMachineNative, rewriteNativeCallPath } from './machine-files';
import { MACHINE_LOCATOR_IDENTITY } from '../locators/machine-locator';
import { sshReadResolution } from './ssh';
import { readArtifact } from './artifacts/artifact-reader';
import { ARTIFACT_LOCATOR_IDENTITY } from './artifact-locator';

/**
 * The `path` argument selects the authority (design D6). A bare or `file:`
 * path resolves on the current Machine; a relative path resolves from the
 * entered Workspace root; `machine://<name>/<path>` names its own Machine.
 * Every Machine target — this process's own Machine included — runs on that
 * Machine through `MachineConnector` (design D8), and every reported path is a
 * canonical locator. Every other locator scheme keeps its own reader: `kb://`
 * resolves through the Run owner's current Knowledge access on every call,
 * `http://`/`https://` use the API process's own outbound HTTP, `media://`,
 * `projects://`, `skill://`, `artifact://`, `job://`, and `ssh://` keep their
 * existing routing, and none of them binds a worker. An unimplemented scheme
 * fails closed.
 */
function executeNative(
  context: ToolContext,
  call: NativeCall,
): Promise<ToolResult> {
  const target = resolveMachinePath(call.input.path, {
    workspaceRoot: context.workspaceRoot?.current(),
    defaultMachine: context.defaultMachine,
    localMachine: context.localMachine,
  });

  if (target.kind === 'invalid')
    return Promise.resolve({
      status: 'error',
      type: 'invalid_path',
      message: target.message,
    });

  if (target.kind === 'machine')
    return executeMachineNative(
      context,
      rewriteNativeCallPath(call, target.locator),
      call.input.path,
    );

  const scheme = parsePathScheme(call.input.path);

  if (scheme === undefined) return Promise.resolve(unknownSchemeResult());
  const reader = readerByScheme().get(scheme.scheme);

  return reader === undefined
    ? Promise.resolve(unknownSchemeResult())
    : reader.read(context, call, scheme.rest);
}

/** The readers of the built-in grammars; the tools feature contributes them. */
export const LOCATOR_READERS: ReadonlyArray<LocatorReader> = [
  {
    identity: MACHINE_LOCATOR_IDENTITY,
    read: (context, call) =>
      executeMachineNative(context, call, call.input.path),
  },
  // The lower-cased scheme selects the branch; the branch re-parses the
  // submitted text, which policy matched, and requests its canonical form.
  {
    identity: WEB_LOCATOR_IDENTITY,
    read: (context, call) => executeWebRead(context, call),
  },
  {
    identity: ARTIFACT_LOCATOR_IDENTITY,
    read: (context, call) =>
      readArtifact(context, call.operation, call.input.path),
  },
];

/** Whether native `read` dispatches this parsed, lower-cased scheme now. */
export function readAcceptsScheme(scheme: string): boolean {
  return readerByScheme().has(scheme);
}

/** The grammar of the reader that dispatches this parsed, lower-cased scheme. */
export function readLocatorIdentity(
  scheme: string,
): LocatorIdentity | undefined {
  return readerByScheme().get(scheme)?.identity;
}

/** Every parsed, lower-cased scheme native `read` dispatches now. */
export function readLocatorSchemes(): ReadonlyArray<string> {
  return [...readerByScheme().keys()];
}

/** Read successes with source text render as text; image, PDF, and skill
 * catalog results carry none and retain their JSON rendering. */
function renderReadResultText(result: ToolResult): string | undefined {
  return result.status === 'success' &&
    (result.kind === 'file' ||
      result.kind === 'directory' ||
      result.kind === 'chat-index') &&
    isString(result.content)
    ? renderReadText(result)
    : undefined;
}

export const nativeReadTool: Tool<{ path: string }> = hostCapabilityTool({
  id: 'read',
  classification: 'read_only',
  description: loadPackagedToolDescription('read'),
  inputSchema: z.strictObject({ path: z.string().min(1) }),
  admission: { resolution: sshReadResolution },
  resolvesPathFromWorkspace: true,
  renderText: renderReadResultText,
  execute: (context, input) =>
    executeNative(context, { operation: 'read', input }),
});

export const nativeEditTool: Tool<{
  path: string;
  oldText: string;
  newText: string;
}> = hostCapabilityTool({
  id: 'edit',
  classification: 'write_low_risk',
  description: loadPackagedToolDescription('edit'),
  inputSchema: z.strictObject({
    path: z.string().min(1),
    oldText: z.string().min(1),
    newText: z.string(),
  }),
  ...NATIVE_MUTATION_TRAITS,
  renderText: renderEditText,
  execute: (context, input) =>
    executeNative(context, { operation: 'edit', input }),
});

export const nativeWriteTool: Tool<{
  path: string;
  content: string;
  replace?: boolean;
}> = hostCapabilityTool({
  id: 'write',
  classification: 'write_low_risk',
  description: loadPackagedToolDescription('write'),
  inputSchema: z.strictObject({
    path: z.string().min(1),
    content: z.string(),
    replace: z.boolean().optional(),
  }),
  ...NATIVE_MUTATION_TRAITS,
  renderText: renderWriteText,
  execute: (context, input) =>
    executeNative(context, { operation: 'write', input }),
});
