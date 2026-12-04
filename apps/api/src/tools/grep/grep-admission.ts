/**
 * Permission admission for the native `grep` tool (grep-tool spec, "Each
 * scope is admitted against the grep group on its literal prefix", and the
 * tool-call-permissions requirement "Grep scopes are admitted per scope and
 * files per hit").
 *
 * The call is evaluated once per scope with `scopes` replaced by that scope's
 * canonical prefix, so a field clause on `scopes` sees one string. A reject
 * may also match the submitted spelling or the decoded path on its Machine,
 * and an all-fields reject traverses every submitted scope, prefix, and
 * projected path through internal keys no clause can name. Each candidate file
 * is then judged against the `read` group as a `read` of its canonical
 * locator, so a hit never names content that `read` refuses.
 */

import { type UnknownRecord } from '@workspace/runtime-safety';

import {
  admitPermission,
  type CanonicalEvaluation,
  evaluateCanonicalWithRejectTexts,
  admitDerivedCall,
} from '../permissions/admit';
import { GREP_SCOPES_FIELD } from '../permissions/declared-fields';
import { type EvaluatePermissionOptions } from '../permissions/types';
import {
  grepScopeStrings,
  projectGrepScope,
  type ProjectedGrepScope,
} from './grep-scopes';
import { type ToolContext } from '../types';
import { locatorContext } from '../../machines/workspace-path';
import type { PermissionDecision } from '../../db/schema';

/**
 * The `grep` group decision for one call: the first rejection in scope order,
 * or the allow of the last scope. `undefined` means no trusted policy was
 * supplied, which the runner converts to a fail-closed rejection.
 */
export function evaluateGrepPermission(
  args: UnknownRecord,
  context: ToolContext,
): PermissionDecision | undefined {
  const root = context.workspaceRoot?.current();
  const scopes = grepScopeStrings(args, root);

  if (scopes === undefined) {
    return admitPermission(context, (evaluate) =>
      evaluate({ toolId: 'grep', args }),
    );
  }

  const projected = projectScopes(scopes, context);

  const texts: GrepCallTexts = {
    scopes,
    prefixes: projected.map((scope) => scope.prefix),
    projectedPaths: projected.flatMap((scope) =>
      scope.projectedPath === undefined ? [] : [scope.projectedPath],
    ),
  };

  return admitPermission(context, (evaluate) => {
    let last: PermissionDecision | undefined;

    for (const scope of projected) {
      last = evaluateCanonicalWithRejectTexts(
        evaluate,
        scopeDecisionTexts(args, scope, texts),
      );

      if (last.decision === 'reject') return last;
    }

    // `scopes` is non-empty by schema, so `last` is always decided here.
    return last ?? evaluate({ toolId: 'grep', args });
  });
}

/** Every scope projected against this call's own Machine placement. */
function projectScopes(
  scopes: ReadonlyArray<string>,
  context: ToolContext,
): ReadonlyArray<ProjectedGrepScope> {
  const locator = locatorContext(context);

  return scopes.map((scope) => projectGrepScope(scope, locator));
}

/** Every projected text one call carries through its all-fields rejects. */
type GrepCallTexts = {
  readonly scopes: ReadonlyArray<string>;
  readonly prefixes: ReadonlyArray<string>;
  readonly projectedPaths: ReadonlyArray<string>;
};

/**
 * One scope's texts: its submitted spelling and decoded path are the rejects'
 * to match, and its canonical prefix is the allow's. Every text carries the
 * call's other inputs unchanged.
 */
function scopeDecisionTexts(
  args: UnknownRecord,
  scope: ProjectedGrepScope,
  texts: GrepCallTexts,
): CanonicalEvaluation {
  const rejectTexts: Array<EvaluatePermissionOptions> = [
    {
      toolId: 'grep',
      args: { ...args, [GREP_SCOPES_FIELD]: scope.submitted },
    },
  ];

  if (scope.projectedPath !== undefined)
    rejectTexts.push({
      toolId: 'grep',
      args: { ...args, [GREP_SCOPES_FIELD]: scope.projectedPath },
    });

  return {
    canonical: {
      toolId: 'grep',
      args: {
        ...args,
        [GREP_SCOPES_FIELD]: scope.prefix,
        // Internal keys: traversed by all-fields rejects, never a clause field.
        grepSubmittedScopes: texts.scopes,
        grepScopePrefixes: texts.prefixes,
        grepProjectedPaths: texts.projectedPaths,
      },
    },
    rejectTexts,
  };
}

/** The per-file `read` check and the refusals it counted for the audit. */
export interface GrepReadAdmission {
  /**
   * `true` only when the `read` group allows this canonical locator, and no
   * `read` reject matches one of the extra texts the caller supplies.
   */
  admit(locator: string, rejectTexts?: ReadonlyArray<string>): boolean;
  /**
   * Whether the `read` group would admit this locator, judged without a file
   * record: an excluded directory is counted nowhere and audited nowhere.
   */
  allows(locator: string): boolean;
  /** Files the `read` group refused; owner-visible through the audit only. */
  readonly refused: number;
  /**
   * Record the refusals as one derived `grep-file` decision carrying the
   * count, so the completion audit reports how many files policy hid without
   * one record per file.
   */
  recordRefusals(): void;
}

/** What one call accumulated: refused files and the decision it stands for. */
type ReadAdmissionState = {
  refused: number;
  firstRejection: PermissionDecision | undefined;
};

/** One file's judgement: the call's state, its judge, and the file's texts. */
type FileAdmission = {
  readonly state: ReadAdmissionState;
  readonly verdicts: Map<string, boolean>;
  readonly judge: (
    locator: string,
    rejectTexts?: ReadonlyArray<string>,
  ) => PermissionDecision | undefined;
  readonly locator: string;
  readonly rejectTexts: ReadonlyArray<string> | undefined;
};

/** One file's verdict, counted once for the audit when it is refused. */
function admitFile(input: FileAdmission): boolean {
  const known = input.verdicts.get(input.locator);

  if (known !== undefined) return known;
  const decision = input.judge(input.locator, input.rejectTexts);
  const allowed = decision?.decision === 'allow';
  input.verdicts.set(input.locator, allowed);

  if (allowed) return true;
  input.state.refused += 1;
  input.state.firstRejection ??= decision;

  return false;
}

/**
 * One directory's verdict, judged without a record. A bypass attempt answers
 * its synthetic allow without consulting the policy, so no excluded directory
 * is evaluated.
 */
function allowsDirectory(
  directories: Map<string, boolean>,
  judge: (
    locator: string,
    rejectTexts?: ReadonlyArray<string>,
  ) => PermissionDecision | undefined,
  locator: string,
): boolean {
  const known = directories.get(locator);

  if (known !== undefined) return known;
  const allowed = judge(locator)?.decision === 'allow';
  directories.set(locator, allowed);

  return allowed;
}

/** Record the call's refused files as one derived decision carrying the count. */
function recordRefusal(context: ToolContext, state: ReadAdmissionState): void {
  // Set exactly when a file was refused.
  if (state.firstRejection === undefined) return;
  context.onDerivedDecision?.({
    kind: 'grep-file',
    url: '',
    decision: state.firstRejection,
    count: state.refused,
  });
}

export function createGrepReadAdmission(
  context: ToolContext,
): GrepReadAdmission {
  const judge = (locator: string, rejectTexts?: ReadonlyArray<string>) =>
    admitDerivedCall(context, {
      tool: 'read',
      args: { path: locator },
      rejectTexts,
    });

  // One verdict per file for the whole call: overlapping scopes and a file a
  // Machine returns on two pages count one refused file once. Directory
  // verdicts stay apart: they are never a refused file.
  const verdicts = new Map<string, boolean>();
  const directories = new Map<string, boolean>();
  const state: ReadAdmissionState = { refused: 0, firstRejection: undefined };

  return {
    admit: (locator, rejectTexts) =>
      admitFile({
        state,
        verdicts,
        judge,
        locator,
        rejectTexts,
      }),
    allows: (locator) => allowsDirectory(directories, judge, locator),
    get refused() {
      return state.refused;
    },
    recordRefusals: () => recordRefusal(context, state),
  };
}
