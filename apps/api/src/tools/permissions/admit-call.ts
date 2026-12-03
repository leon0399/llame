import {
  isRecord,
  isString,
  type UnknownRecord,
} from '@workspace/runtime-safety';

import {
  locatorContext,
  resolveMachinePath,
  type LocatorContext,
} from '../../machines/workspace-path';
import type { PermissionDecision } from '../../db/schema';
import {
  type AdmissionResolution,
  type Tool,
  type ToolContext,
  type ToolResult,
} from '../types';
import {
  admitPermission,
  evaluateCanonicalWithRejectTexts,
  evaluateSubmittedThenProjected,
  readOnlyCeiling,
} from './admit';
import { declaredStringProperties } from './declared-fields';
import {
  nativeFileProjection,
  withoutReadSelector,
  type NativeFileProjection,
  type ProjectionKind,
} from './locator-projection';
import { type EvaluatePermissionOptions } from './types';

type SubmittedToolArguments = UnknownRecord;

/**
 * What admission decided for one schema-valid call. `decided` carries the
 * context execution sees, which a resolution may have bound; `refused` is a
 * result that needs no policy; `no_policy` means the context has no trusted
 * policy, a code error the caller fails closed on.
 */
export type CallAdmission =
  | {
      readonly kind: 'decided';
      readonly decision: PermissionDecision;
      readonly context: ToolContext;
    }
  | { readonly kind: 'refused'; readonly result: ToolResult }
  | { readonly kind: 'no_policy' };

/** The admitted schema of an MCP tool is static for the process lifetime. */
const declaredFieldCache = new WeakMap<Tool, ReadonlySet<string>>();

/**
 * Declared string fields for a dynamic MCP tool, checked against its currently
 * admitted declaration. A code-owned tool returns `undefined` (its fields were
 * validated at boot); an MCP tool with an unreadable declaration returns an
 * empty set so every configured field clause fails closed.
 */
function mcpDeclaredStringFields(tool: Tool): ReadonlySet<string> | undefined {
  if (!tool.id.startsWith('mcp__')) return undefined;
  const cached = declaredFieldCache.get(tool);

  if (cached !== undefined) return cached;

  const fields = isRecord(tool.inputSchema)
    ? declaredStringProperties(tool.inputSchema)
    : new Set<string>();

  declaredFieldCache.set(tool, fields);

  return fields;
}

function projectWorkspaceArguments(
  tool: Tool,
  args: SubmittedToolArguments,
  locator: LocatorContext,
): SubmittedToolArguments {
  if (tool.admission?.path !== undefined)
    return projectNativeFileArguments(args, locator);

  return args;
}

/**
 * A native `path`: the one locator rule decides its Machine, so a relative or
 * bare absolute path projects to a canonical locator even with no Workspace
 * (a `machines.default` is enough), and a written locator is canonicalized.
 * Policy must see the address the call will actually reach.
 */
function projectNativeFileArguments(
  args: SubmittedToolArguments,
  locator: LocatorContext,
): SubmittedToolArguments {
  const path = args.path;

  if (!isString(path)) return args;
  const target = resolveMachinePath(path, locator);

  return target.kind === 'machine' && target.locator !== path
    ? { ...args, path: target.locator }
    : args;
}

/**
 * The canonical file a read reaches, when it differs from the submitted
 * resource: a selector windows the read and is never part of the identity,
 * even when the value had no Machine to project to.
 */
function canonicalReadTarget(
  evaluation: LocatorEvaluation,
  canonicalPath: string | undefined,
): string | undefined {
  if (
    canonicalPath === undefined ||
    evaluation.tool.admission?.path !== 'read' ||
    !isString(evaluation.workspaceArgs.path)
  ) {
    return undefined;
  }

  const evaluatedPath = withoutReadSelector(
    evaluation.canonicalValue('path', evaluation.workspaceArgs.path),
  );

  return canonicalPath === evaluatedPath ? undefined : canonicalPath;
}

/**
 * The canonical file a read reaches (a followed link) is judged under the same
 * `read` group, and a reject also matches its projected path — the bare path
 * on its Machine — so a bare-spelled reject keeps its effect on a hit.
 */
function evaluateCanonicalReadPermission(
  context: ToolContext,
  evaluation: LocatorEvaluation,
  decision: PermissionDecision | undefined,
): PermissionDecision | undefined {
  const canonicalPath = canonicalReadTarget(
    evaluation,
    context.canonicalReadPath,
  );

  if (canonicalPath === undefined) return decision;

  const canonicalDecision = admitPermission(context, (evaluate) =>
    evaluateCanonicalWithRejectTexts(evaluate, {
      canonical: {
        ...evaluation.canonicalOptions,
        args: { path: canonicalPath },
      },
      rejectTexts: [
        {
          ...evaluation.optionsFor({ path: canonicalPath }),
          projectFieldValue: (field: string, value: string): string =>
            projectedFieldValue(evaluation.project, field, value),
        },
      ],
    }),
  );

  if (canonicalDecision !== undefined) {
    context.onDerivedDecision?.({
      kind: 'canonical',
      url: canonicalPath,
      decision: canonicalDecision,
    });

    if (canonicalDecision.decision === 'reject') return canonicalDecision;
  }

  return decision;
}

/**
 * Evaluate the trusted process policy for one already-schema-validated call.
 * `undefined` means no trusted policy was supplied (a code error); the caller
 * converts it to a fail-closed rejection. The originally submitted `args` are
 * matched except for Workspace-projected native paths;
 * those projected values are matched instead of their submitted spelling.
 *
 * A native locator is judged twice when normalizing changes it — a web
 * locator whose host, port, encoding, or fragment the request rewrites, or a
 * `kb://`/`skill://` locator written in an equivalent spelling. Any reject
 * that either text matches refuses the call, so a spelling cannot be
 * arranged to miss a reject clause. The allow comes from the normalized text,
 * because an allow names the resource the call will actually reach and the
 * two texts are one resource; a redirect hop is a different resource, which
 * is why each hop is admitted in its own right instead.
 */
function evaluateToolPermission(
  tool: Tool,
  args: SubmittedToolArguments,
  context: ToolContext,
): PermissionDecision | undefined {
  // A tool that declares its own admission, such as `grep` per scope on each
  // scope's literal prefix, is decided by it instead of the locator rule.
  const evaluate = tool.admission?.evaluate;

  return evaluate === undefined
    ? evaluateLocatorToolPermission(tool, args, context)
    : evaluate(args, context);
}

/** One locator tool's prepared evaluation: its projections and its texts. */
type LocatorEvaluation = {
  readonly tool: Tool;
  readonly args: SubmittedToolArguments;
  readonly workspaceArgs: SubmittedToolArguments;
  readonly optionsFor: (
    callArgs: SubmittedToolArguments,
  ) => EvaluatePermissionOptions;
  /** The scheme-aware projection of one field, as the tool itself reads it. */
  readonly project: NativeFileProjection;
  readonly canonicalValue: (field: string, value: string) => string;
  readonly canonicalOptions: EvaluatePermissionOptions;
  /** The trusted facts every projection of this call resolves against. */
  readonly locator: LocatorContext;
};

/** The evaluator options of one call's submitted arguments. */
function permissionOptionsFor(
  tool: Tool,
): (callArgs: SubmittedToolArguments) => EvaluatePermissionOptions {
  return (callArgs) => ({
    toolId: tool.id,
    args: callArgs,
    validFields: mcpDeclaredStringFields(tool),
  });
}

/** The canonical text of one projected field. */
function canonicalValueFor(
  project: NativeFileProjection,
): (field: string, value: string) => string {
  return (field, value) => project(field, value).canonical;
}

/** A projection's reject text: the decoded Machine path, else the canonical. */
function projectedFieldValue(
  project: NativeFileProjection,
  field: string,
  value: string,
): string {
  const projection = project(field, value);

  return projection.projectedPath ?? projection.canonical;
}

/** `stop` names its job locators in `jobs`; every other tool declares its `path`. */
function projectionKindOf(tool: Tool): ProjectionKind | undefined {
  return tool.id === 'stop' ? 'stop' : tool.admission?.path;
}

/** Everything one locator call decides, prepared before its group is chosen. */
function prepareLocatorEvaluation(
  tool: Tool,
  args: SubmittedToolArguments,
  context: ToolContext,
): LocatorEvaluation {
  const locator = locatorContext(context);

  const workspaceArgs = projectWorkspaceArguments(tool, args, locator);

  const project = nativeFileProjection(projectionKindOf(tool), locator);
  const optionsFor = permissionOptionsFor(tool);
  const canonicalValue = canonicalValueFor(project);

  return {
    tool,
    args,
    workspaceArgs,
    optionsFor,
    project,
    canonicalValue,
    locator,
    canonicalOptions: {
      ...optionsFor(workspaceArgs),
      projectFieldValue: canonicalValue,
    },
  };
}

/**
 * The submitted text's own options: a read's selector windows the resource and
 * never becomes part of the text its group matches.
 */
function submittedOptions(
  evaluation: LocatorEvaluation,
): EvaluatePermissionOptions {
  return {
    ...evaluation.optionsFor(evaluation.args),
    projectFieldValue:
      evaluation.tool.admission?.path === 'read'
        ? (field: string, value: string) =>
            field === 'path' ? withoutReadSelector(value) : value
        : undefined,
  };
}

/**
 * A native path tool's decision: an allow is decided on the canonical locator
 * alone, while a reject that matches the submitted spelling or the decoded
 * Machine path still refuses (design D7).
 */
function nativePathDecision(
  context: ToolContext,
  evaluation: LocatorEvaluation,
): PermissionDecision | undefined {
  const rejectTexts: Array<EvaluatePermissionOptions> = [
    submittedOptions(evaluation),
    {
      ...evaluation.optionsFor(evaluation.args),
      projectFieldValue: (field: string, value: string) => {
        const projection = evaluation.project(field, value);

        return projection.projectedPath ?? projection.canonical;
      },
    },
  ];

  return admitPermission(context, (evaluate) =>
    evaluateCanonicalWithRejectTexts(evaluate, {
      canonical: evaluation.canonicalOptions,
      rejectTexts,
    }),
  );
}

/**
 * Every other tool keeps its own two-text rules; its projection is the
 * scheme-aware one from `nativeFileProjection` (and none at all for MCP).
 */
function submittedPermissionDecision(
  context: ToolContext,
  evaluation: LocatorEvaluation,
): PermissionDecision | undefined {
  return admitPermission(context, (evaluate) =>
    evaluateSubmittedThenProjected(
      evaluate,
      submittedOptions(evaluation),
      evaluation.canonicalOptions,
    ),
  );
}

/** The group branch one locator call takes; each decides its own texts. */
function decideLocatorPermission(
  context: ToolContext,
  evaluation: LocatorEvaluation,
): PermissionDecision | undefined {
  if (evaluation.tool.admission?.path !== undefined)
    return nativePathDecision(context, evaluation);

  return submittedPermissionDecision(context, evaluation);
}

function evaluateLocatorToolPermission(
  tool: Tool,
  args: SubmittedToolArguments,
  context: ToolContext,
): PermissionDecision | undefined {
  const evaluation = prepareLocatorEvaluation(tool, args, context);
  const decision = decideLocatorPermission(context, evaluation);

  return evaluateCanonicalReadPermission(context, evaluation, decision);
}

function decided(
  decision: PermissionDecision | undefined,
  context: ToolContext,
): CallAdmission {
  return decision === undefined
    ? { kind: 'no_policy' }
    : { kind: 'decided', decision, context };
}

/**
 * Admit one schema-valid call: the one place that decides whether a tool may
 * run. In order, the `read-only` ceiling (a rejected call resolves no SSH
 * destination, asks for no grep scope, and evaluates no permission group, and
 * records the same decision path as a policy reject), the tool's destination
 * resolution (an `ssh://` read or a `bash` cwd), its policy-free refusal, and
 * the policy evaluation.
 */
export async function admitCall(
  tool: Tool,
  submittedArgs: SubmittedToolArguments,
  context: ToolContext,
): Promise<CallAdmission> {
  const ceiling = readOnlyCeiling(context, tool, submittedArgs);

  if (ceiling !== undefined) return decided(ceiling, context);

  const { resolution } = tool.admission ?? {};

  const resolved: AdmissionResolution =
    resolution?.applies(submittedArgs) === true
      ? await resolution.admit(submittedArgs, context)
      : { kind: 'none' };

  if (resolved.kind === 'refused') return resolved;

  // Policy is not asked for a call the tool can never serve, such as a grep
  // scope this process cannot search.
  const refusal = tool.admission?.refuse?.(submittedArgs, context);

  if (refusal !== undefined) return { kind: 'refused', result: refusal };

  return resolved.kind === 'decided'
    ? resolved
    : decided(evaluateToolPermission(tool, submittedArgs, context), context);
}

/**
 * Preview the permission decision for a schema-valid tool call without
 * recording activity or executing the tool.
 */
export function previewCall(
  tool: Tool,
  args: SubmittedToolArguments,
  context: ToolContext,
): boolean {
  // The `read-only` ceiling refuses before anything else, exactly as in
  // `admitCall`, so no caller plans a call the attempt cannot make.
  if (readOnlyCeiling(context, tool, args) !== undefined) return false;

  // A preview is synchronous: it cannot resolve a destination such as an ssh
  // host, and the allow must be decided on the resolved locator, so it fails
  // closed.
  if (tool.admission?.resolution?.applies(args) === true) return false;

  return evaluateToolPermission(tool, args, context)?.decision === 'allow';
}
