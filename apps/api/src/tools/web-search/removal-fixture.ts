import { compileToolPermissionMap } from '../permissions';
import { type PermissionGroup } from '../permissions';
import { type ToolContext } from '../types';
import { createResultRemoval, type ResultRemoval } from './removal';
import type { PermissionMode } from '../../db/schema/permission-mode';

/**
 * The removal rule of a call whose `read` group is `read` and whose query
 * excludes `excludedHosts`. An absent `read` group leaves the context without
 * a compiled policy, which removes nothing: the fixture for a call that does
 * not test removal.
 */
export function removalFor(
  read: PermissionGroup | undefined,
  excludedHosts: ReadonlyArray<string> = [],
  permissionMode?: PermissionMode,
): ResultRemoval {
  return createResultRemoval(
    {
      configuredCredentials: [],
      userId: 'owner',
      chatId: 'chat',
      tenantDb: {
        runAs: () => Promise.reject(new Error('no database in this test')),
      },
      ...(read !== undefined && {
        permissionPolicy: compileToolPermissionMap({ read }, 'test-policy'),
      }),
      ...(permissionMode !== undefined && { permissionMode }),
    } satisfies ToolContext,
    excludedHosts,
  );
}
