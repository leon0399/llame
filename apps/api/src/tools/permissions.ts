// Entry for code outside tools/. Tools-internal code imports tools/permissions/* directly.
export {
  OWNER_ROUTE,
  admitPermission,
  decidePermission,
  evaluateCanonicalWithRejectTexts,
  type AdmissionMode,
} from './permissions/admit';

export {
  isDerivedLocatorKind,
  type DerivedDecision,
  type DerivedDecisionRecord,
} from './permissions/derived-decision';

export { compileToolPermissionMap } from './permissions/compile-permissions';

export { compileRegexMatcher } from './permissions/matcher';

export {
  REJECTED_HOP_MESSAGE,
  REJECTED_URL_BOUND,
  isRejectedHopUrl,
  permissionDeniedResult,
  rejectedHopUrl,
} from './permissions/messages';

export { DEFAULT_PERMISSION_MODE } from './permissions/permission-mode';

export type {
  CompiledPolicy,
  PermissionClause,
  PermissionGroup,
  PermissionMatcher,
  ToolPermissionMap,
} from './permissions/types';
