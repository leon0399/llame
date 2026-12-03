// Entry for code outside tools/. Tools-internal code imports tools/permissions/* directly.
export { admitCall, previewCall } from './permissions/admit-call';

export {
  OWNER_ROUTE,
  admitPermission,
  decidePermission,
  evaluateCanonicalWithRejectTexts,
  evaluateSubmittedThenProjected,
  type AdmissionMode,
} from './permissions/admit';

export {
  isDerivedLocatorKind,
  type DerivedLocatorKind,
  type DerivedDecision,
  type DerivedDecisionRecord,
} from './permissions/derived-decision';

export { compileToolPermissionMap } from './permissions/compile-permissions';

export {
  nativeFileProjection,
  projectNativeFilePath,
} from './permissions/locator-projection';

export { compileRegexMatcher } from './permissions/matcher';

export {
  REJECTED_ADDRESS_MESSAGE,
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
