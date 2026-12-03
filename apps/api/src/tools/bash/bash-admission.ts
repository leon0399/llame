import { isString, type UnknownRecord } from '@workspace/runtime-safety';

import { isMachineLocator } from '../../machines/machine-locator';
import {
  admitPermission,
  evaluateCanonicalWithRejectTexts,
} from '../permissions/admit';
import {
  BASH_COMMAND_FIELD,
  BASH_COMMAND_TOOL_ID,
} from '../permissions/bash-command-field';
import { type EvaluatePermissionOptions } from '../permissions/types';
import {
  canonicalMachineLocator,
  locatorContext,
  resolveMachinePath,
  type LocatorContext,
} from '../../machines/workspace-path';
import { type ToolAdmission, type ToolContext } from '../types';
import type { PermissionDecision } from '../../db/schema';

/** A `bash` cwd as the one locator rule reads it: the text policy allows on,
 *  and the decoded Machine path a reject written against a bare path names. */
type BashCwdProjection = {
  readonly canonical?: string;
  readonly projectedPath?: string;
};

function projectBashCwd(
  cwd: string | undefined,
  context: LocatorContext,
): BashCwdProjection {
  const value = cwd ?? context.workspaceRoot;

  if (value === undefined) return {};
  const target = resolveMachinePath(value, context);

  if (target.kind === 'machine')
    return { canonical: target.locator, projectedPath: target.path };

  // A Machine listing keeps its submitted text; any other scheme keeps the
  // caller's routing and is matched as written.
  return {
    canonical: isMachineLocator(value) ? canonicalMachineLocator(value) : value,
  };
}

/**
 * `bash`'s `cwd`: a `machine://` locator is canonicalized as written, and an
 * omitted, Workspace-relative, or bare absolute one resolves the way a native
 * path does. An omitted cwd with no Workspace stays unmatched.
 */
function projectBashArguments(
  args: UnknownRecord,
  bashCwd: BashCwdProjection,
): UnknownRecord {
  const cwd = isString(args.cwd) ? args.cwd : undefined;

  if (args.cwd !== undefined && cwd === undefined) return args;

  return bashCwd.canonical === undefined || bashCwd.canonical === args.cwd
    ? args
    : { ...args, cwd: bashCwd.canonical };
}

/** The evaluator options of one call's arguments: `command` matches with
 *  flexible whitespace. */
function optionsFor(args: UnknownRecord): EvaluatePermissionOptions {
  return {
    toolId: BASH_COMMAND_TOOL_ID,
    args,
    isFlexibleWhitespaceField: (field) => field === BASH_COMMAND_FIELD,
  };
}

/** Bash's decision: the resolved cwd allows, and its Machine path rejects. */
function evaluateBashPermission(
  args: UnknownRecord,
  context: ToolContext,
): PermissionDecision | undefined {
  const bashCwd = projectBashCwd(
    isString(args.cwd) ? args.cwd : undefined,
    locatorContext(context),
  );

  const rejectTexts = [optionsFor(args)];

  if (bashCwd.projectedPath !== undefined)
    rejectTexts.push(optionsFor({ ...args, cwd: bashCwd.projectedPath }));

  return admitPermission(context, (evaluate) =>
    evaluateCanonicalWithRejectTexts(evaluate, {
      canonical: optionsFor(projectBashArguments(args, bashCwd)),
      rejectTexts,
    }),
  );
}

export const bashAdmission: ToolAdmission = {
  evaluate: evaluateBashPermission,
};
