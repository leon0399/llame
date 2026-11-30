import { similarNames } from '@workspace/native-file-tools';
import type { NativeFailureResult } from '@workspace/machine-protocol';
import type {
  MachineRequestOptions,
  MachineSession,
} from '../machine-session.js';
import { failure, rpc } from './files-common.js';

function missingFileResult(
  path: string,
  names: Array<string>,
): NativeFailureResult {
  const basename = path.slice(path.lastIndexOf('/') + 1);
  const suggestions = similarNames(basename, names);

  return {
    status: 'error',
    type: 'not_found',
    message:
      suggestions.length === 0
        ? 'File not found.'
        : `File not found. Similar names in the same directory: ${suggestions.join(', ')}.`,
  };
}

/** Optional spelling suggestions after the requested file was admitted and missing. */
export async function suggestMissingPath(
  session: MachineSession,
  path: string,
  options?: MachineRequestOptions,
): Promise<NativeFailureResult> {
  const parentPath = path.slice(0, path.lastIndexOf('/')) || '/';

  const response = await rpc(
    session,
    (files, callOptions) =>
      files.listDirectory(
        { path: parentPath, offset: 0, limit: 1000 },
        callOptions,
      ),
    options,
  );

  if (response.result.case === 'failure') {
    if (failure(response.result.value)?.type === 'not_found') {
      return {
        status: 'error',
        type: 'not_found',
        message: 'File not found. Parent directory does not exist.',
      };
    }

    return (
      failure(response.result.value) ?? {
        status: 'error',
        type: 'not_found',
        message: 'File not found.',
      }
    );
  }

  if (response.result.case !== 'directory') {
    throw new Error('Parent directory response did not contain a listing.');
  }

  return missingFileResult(
    path,
    response.result.value.entries.map((item) => item.name),
  );
}
