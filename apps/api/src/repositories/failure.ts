import { STATUS_CODES } from 'node:http';

import { HttpException, HttpStatus } from '@nestjs/common';

import { type ExecutorGitErrorCode } from '../machines/executor-git-error';

/**
 * The typed failure envelope of the repository and checkout routes
 * (openspec `repositories` "Registration and removal map failures to typed
 * statuses"). The body is exactly the documented error shape — `statusCode`,
 * `error`, `message`, `code` — so the OpenAPI error schema and a real response
 * cannot drift apart.
 */

// Every code these routes answer, in one closed vocabulary.
export const REPOSITORY_FAILURE_CODES = [
  'not_found',
  'remote_taken',
  'alias_taken',
  'path_taken',
  'worktrees_present',
  'worktree_not_clean',
  'worktree_removal_pending',
  'worktree_in_use',
  'worktree_mount_present',
  'worktree_removal_unknown',
  'worktree_removal_incomplete',
  'invalid_display_name',
  'invalid_force',
  'invalid_path',
  'invalid_remote',
  'invalid_selector',
  'not_a_directory',
  'origin_mismatch',
  'not_a_repository',
  'invalid_worktree_base',
  'tool_not_allowed',
  'permission_denied',
  'executor_unavailable',
  'machine_unavailable',
  'machine_identity_mismatch',
  'machine_update_required',
  'git_failed',
  'worktree_inventory_busy',
  'worktree_inventory_limit',
] as const;

export type RepositoryFailureCode = (typeof REPOSITORY_FAILURE_CODES)[number];

// Each code has exactly one status, so a call site cannot pair the wrong pair.
const STATUS: Record<RepositoryFailureCode, HttpStatus> = {
  not_found: HttpStatus.NOT_FOUND,
  remote_taken: HttpStatus.CONFLICT,
  alias_taken: HttpStatus.CONFLICT,
  path_taken: HttpStatus.CONFLICT,
  worktrees_present: HttpStatus.CONFLICT,
  worktree_not_clean: HttpStatus.CONFLICT,
  worktree_removal_pending: HttpStatus.CONFLICT,
  worktree_in_use: HttpStatus.CONFLICT,
  worktree_mount_present: HttpStatus.CONFLICT,
  worktree_removal_unknown: HttpStatus.CONFLICT,
  worktree_removal_incomplete: HttpStatus.CONFLICT,
  invalid_display_name: HttpStatus.UNPROCESSABLE_ENTITY,
  invalid_force: HttpStatus.UNPROCESSABLE_ENTITY,
  invalid_path: HttpStatus.UNPROCESSABLE_ENTITY,
  invalid_remote: HttpStatus.UNPROCESSABLE_ENTITY,
  invalid_selector: HttpStatus.UNPROCESSABLE_ENTITY,
  not_a_directory: HttpStatus.UNPROCESSABLE_ENTITY,
  origin_mismatch: HttpStatus.UNPROCESSABLE_ENTITY,
  not_a_repository: HttpStatus.UNPROCESSABLE_ENTITY,
  invalid_worktree_base: HttpStatus.UNPROCESSABLE_ENTITY,
  tool_not_allowed: HttpStatus.FORBIDDEN,
  permission_denied: HttpStatus.FORBIDDEN,
  executor_unavailable: HttpStatus.SERVICE_UNAVAILABLE,
  machine_unavailable: HttpStatus.SERVICE_UNAVAILABLE,
  // A Machine bound to another computer's instance id stays unusable until an
  // operator checks it and rebinds the name (`machines:forget`).
  machine_identity_mismatch: HttpStatus.SERVICE_UNAVAILABLE,
  machine_update_required: HttpStatus.SERVICE_UNAVAILABLE,
  git_failed: HttpStatus.BAD_GATEWAY,
  worktree_inventory_busy: HttpStatus.SERVICE_UNAVAILABLE,
  worktree_inventory_limit: HttpStatus.BAD_GATEWAY,
};

/**
 * The route code for one executor refusal. The daemon's own
 * `path_not_registered` is its refusal of the address, which these routes
 * answer as 403 `permission_denied`; every other code is already one of theirs.
 */
export function checkoutFailureCode(
  code: ExecutorGitErrorCode,
): RepositoryFailureCode {
  return code === 'path_not_registered' ? 'permission_denied' : code;
}

/** The exception one typed failure answers with. */
export function repositoryFailure(
  code: RepositoryFailureCode,
  message: string,
): HttpException {
  const statusCode = STATUS[code];

  return new HttpException(
    {
      statusCode,
      error: STATUS_CODES[statusCode] ?? 'Error',
      message,
      code,
    },
    statusCode,
  );
}

/** A repository or checkout the caller does not own is simply not there. */
export function notFound(): HttpException {
  return repositoryFailure('not_found', 'Repository record not found');
}

/**
 * A repository, or a `main` checkout, that still has child `worktree` rows.
 * Each row names a directory that only the guarded worktree route removes, so
 * a plain delete must not cascade the rows and leave the directories behind.
 */
export function worktreesPresent(): HttpException {
  return repositoryFailure(
    'worktrees_present',
    'Worktrees still exist. Remove them with DELETE /api/v1/checkouts/:id/worktree first.',
  );
}
