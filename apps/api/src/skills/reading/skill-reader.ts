import {
  readResolvedFile,
  type NativeReadOptions,
} from '@workspace/native-file-tools';
import {
  formatMachineLocator,
  isMachineLocator,
  parseMachineLocator,
} from '../../locators/machine-locator';
import {
  BARE_NUMBER_NOTE,
  LISTING_RANGE_FORMS,
  placeListingSelector,
  type ListingRefusal,
} from '../../tools/listing-window';
import { type NativeCall } from '../../tools/locator-reader';
import { executeMachineNative } from '../../tools/machine-files';
import { readAttributionReserve } from '../../tools/model-text';
import {
  admitPermission,
  evaluateCanonicalWithRejectTexts,
  permissionDeniedResult,
} from '../../tools/permissions';
import { type ToolContext, type ToolResult } from '../../tools/types';
import { skillCatalogEnvelope, skillResultEnvelope } from './skill-results';
import {
  NO_SKILL_SELECTION,
  isSkillCatalogResult,
  resolveSkillLocator,
  skillCatalogUnavailableResult,
  type ResolvedSkillTarget,
} from '../skill-target';
import { workspaceSkillSources } from '../workspace-skill-sources';

/**
 * Skill locators are read-only. The catalog resolves the current winning
 * package on every call, so a removed or newly invalid package fails here
 * rather than serving stale bytes. Operator roots stay installation
 * resources, and the bound Workspace's own roots are Machine locators the
 * attempt's snapshot read from the Workspace's Machine.
 */
export async function executeSkill(
  context: ToolContext,
  call: NativeCall,
  rest: string,
): Promise<ToolResult> {
  if (call.operation !== 'read') return skillMutationUnsupportedResult();
  context.abortSignal?.throwIfAborted();
  const catalog = context.skillCatalog;

  if (catalog === undefined) return skillCatalogUnavailableResult();
  const root = context.workspaceRoot?.current();

  const extraSources =
    root === undefined ? undefined : workspaceSkillSources(root);

  const resolved = await resolveSkillLocator(
    catalog,
    rest,
    context.skillSelection ?? NO_SKILL_SELECTION,
    extraSources,
  );

  if ('status' in resolved) return resolved;

  if (isSkillCatalogResult(resolved)) {
    const window = catalogWindow(resolved.selector, resolved.entries.length);

    if ('status' in window) return window;

    return skillCatalogEnvelope(resolved.entries, window);
  }

  const refusal = machineSkillRefusal(context, resolved);

  if (refusal !== undefined) return refusal;

  return readResolvedSkillTarget(context, resolved);
}

/**
 * A Machine package's file is judged again on its canonical Machine locator
 * and that bare path: the `read` group allowed the `skill://` text, but a
 * reject written for the Machine location must still refuse the bytes.
 */
function machineSkillRefusal(
  context: ToolContext,
  target: ResolvedSkillTarget,
): ToolResult | undefined {
  if (!isMachineLocator(target.skillDirectory)) return undefined;
  const parsed = parseMachineLocator(target.hostPath);

  if (parsed.kind !== 'path') return undefined;
  const locator = formatMachineLocator(parsed.name, parsed.path);

  if (locator === undefined) return undefined;

  const decision = admitPermission(context, (evaluate) =>
    evaluateCanonicalWithRejectTexts(evaluate, {
      canonical: { toolId: 'read', args: { path: target.locator } },
      rejectTexts: [
        { toolId: 'read', args: { path: locator } },
        { toolId: 'read', args: { path: parsed.path } },
      ],
    }),
  );

  return decision?.decision === 'reject'
    ? permissionDeniedResult(decision.reason)
    : undefined;
}

/**
 * The bytes of one resolved package file. A Machine Workspace's skill files
 * live on the Machine and are read there; every other target is read locally
 * under the ordinary host symbolic-link semantics. The skill envelope supplies
 * the package attribution either way.
 */
async function readResolvedSkillTarget(
  context: ToolContext,
  target: ResolvedSkillTarget,
): Promise<ToolResult> {
  const envelope = skillResultEnvelope(target);

  if (isMachineLocator(target.hostPath)) {
    const machineResult = await readMachineSkillFile(context, target);

    return machineResult.status === 'success'
      ? { ...machineResult, ...envelope }
      : machineResult;
  }

  const options: NativeReadOptions = {
    displayPath: target.locator,
    reserveCodeUnits: readAttributionReserve(envelope),
    followSymlinks: true,
    signal: context.abortSignal,
    media: context.media?.readMedia(target.locator, context.toolCallId),
  };

  const result = await readResolvedFile(
    target.hostPath,
    target.selector === undefined
      ? options
      : { ...options, selector: target.selector },
  );

  return result.status === 'success' ? { ...result, ...envelope } : result;
}

/**
 * A Machine Workspace's skill files live on the Machine, so the catalog
 * resolves them to Machine locators and this branch reads them there. The
 * read's reported path is a Machine locator; the skill envelope supplies the
 * package attribution as it does for a local package.
 */
function readMachineSkillFile(
  context: ToolContext,
  target: ResolvedSkillTarget,
): Promise<ToolResult> {
  const parsed = parseMachineLocator(target.hostPath);

  if (parsed.kind !== 'path')
    return Promise.resolve(skillCatalogUnavailableResult());
  const selector = target.selector ?? parsed.selector;
  const locator = formatMachineLocator(parsed.name, parsed.path, selector);

  if (locator === undefined)
    return Promise.resolve(skillCatalogUnavailableResult());

  return executeMachineNative(
    context,
    { operation: 'read', input: { path: locator } },
    locator,
  );
}

/**
 * The catalog listing pages with the native single-range selector, so it
 * accepts exactly the ranges a file read accepts — including the inclusive
 * `N-M` end, the `N+K` length, the open-ended `N-`, and the `-K` tail, which
 * the catalog's own entry count places the way a file's line count places it.
 * Anything the grammar accepts but a listing cannot express (`:raw`,
 * `:outline`, comma multi-range) fails rather than silently answering with the
 * first page. `N-` and `+` operands are validated by the shared parser, so
 * `:0-0` and `:5-2` fail.
 */
function catalogWindow(
  selector: string | undefined,
  count: number,
): { readonly offset: number; readonly limit?: number } | ToolResult {
  const placed = placeListingSelector(SKILL_CATALOG_LOCATOR, selector, count);

  if ('refusal' in placed) {
    return invalidCatalogSelectorResult(catalogRefusal(placed.refusal));
  }

  return placed.window;
}

/** The catalog's wording of a refusal: the applier's own text when it judged
 *  the selector, and the catalog's sentence for each shape it names. */
function catalogRefusal(refusal: ListingRefusal): string {
  if (refusal.kind === 'invalid') return refusal.message;

  return refusal.kind === 'outline'
    ? 'The :outline member is not supported for the skill catalog.'
    : `The skill catalog accepts ${LISTING_RANGE_FORMS}; comma ranges and :raw are not supported. ${BARE_NUMBER_NOTE}`;
}

const SKILL_CATALOG_LOCATOR = 'skill://';

function invalidCatalogSelectorResult(message: string): ToolResult {
  return { status: 'error', type: 'invalid_selector', message };
}

function skillMutationUnsupportedResult(): ToolResult {
  return {
    status: 'error',
    type: 'unsupported_operation',
    message: 'Skill locators are read-only; edit and write cannot target them.',
  };
}
