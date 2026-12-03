import {
  admitPermission,
  evaluateSubmittedThenProjected,
} from '../permissions/admit';
import { projectNativeFilePath } from '../permissions/locator-projection';
import { type DerivedLocatorKind } from '../permissions/derived-decision';
import { type ToolContext } from '../types';
import type { PermissionDecision } from '../../db/schema';

/**
 * Evaluates the read policy against a raw locator before applying its
 * `derived-locator projection`.
 */
export type AdmitDerivedLocator = (
  kind: DerivedLocatorKind,
  url: string,
) => PermissionDecision;

/** Judges a canonical address against the full address locator for its request. */
export type AdmitAddress = (address: string, locator: string) => boolean;

/** Projects a derived locator exactly as the request will use it. */
const PROJECT_DERIVED_LOCATOR = (_field: string, value: string): string =>
  projectNativeFilePath(value).canonical;

/**
 * What the `read` policy decides for a web locator that no `read` call submits
 * — the same submitted-then-projected reject precedence a submitted call gets,
 * used by `web_search` to drop the results its own `read` group rejects.
 * `undefined` means no compiled policy, as for every other admission.
 */
export function evaluateWebLocatorRead(
  context: ToolContext,
  url: string,
): PermissionDecision | undefined {
  const options = { toolId: 'read', args: { path: url } };

  return admitPermission(context, (evaluate) =>
    evaluateSubmittedThenProjected(evaluate, options, {
      ...options,
      projectFieldValue: PROJECT_DERIVED_LOCATOR,
    }),
  );
}

/**
 * Builds one call's reject-only address admission check. A raw-text rejection
 * gets the same precedence as for a submitted call, then the
 * `derived-locator projection` is evaluated. Allows are not evaluated as address permissions: a domain
 * allowlist names the requested host, not the public addresses it resolves to
 * (design D3). A missing compiled policy cannot attribute an address decision
 * and therefore fails closed without reporting one.
 */
export function createAddressAdmission(context: ToolContext): AdmitAddress {
  const report = context.onDerivedDecision;
  const reportedRefusals = new Set<string>();

  return (address, locator) => {
    const decision = evaluateWebLocatorRead(context, locator);

    if (decision === undefined) return false;

    const refused =
      decision.decision === 'reject' &&
      (decision.reason === 'explicit_reject' ||
        decision.reason === 'input_limit');

    if (!refused) return true;

    const key = JSON.stringify([address, decision.reason, decision.reference]);

    if (!reportedRefusals.has(key)) {
      reportedRefusals.add(key);
      report?.({ kind: 'address', url: locator, decision });
    }

    return false;
  };
}

/**
 * The fail-closed decision for a context with no compiled policy — a code
 * error, not a caller choice. No derived locator is admitted, and there is no
 * policy instance to attribute the refusal to, so the id is empty rather than
 * invented.
 */
const NO_POLICY: PermissionDecision = {
  policyId: '',
  decision: 'reject',
  reason: 'no_allow',
  reference: null,
};

/**
 * Builds one call's admission check for its derived locators. Each locator
 * first gets the same as-written rejection check as a submitted call, then the
 * derived-locator projection decides whenever that check is allow or
 * `no_allow`. Nothing is cached and no decision carries to the next locator: a
 * page that is admitted at one URL cannot launder another through it.
 */
export function createDerivedAdmission(
  context: ToolContext,
): AdmitDerivedLocator {
  const report = context.onDerivedDecision;

  return (kind, url) => {
    const decision = evaluateWebLocatorRead(context, url) ?? NO_POLICY;
    report?.({ kind, url, decision });

    return decision;
  };
}
