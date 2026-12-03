import { type RawInstanceConfig } from '../stead-config';
import type {
  ModelRoleCandidate,
  ModelRoleConfig,
  RawModelRoleCandidate,
  RawFailoverMatrix,
  RawFailoverCell,
  FailoverMatrix,
  FailoverCell,
  FailoverOrigin,
  FailureGroup,
} from '../model-roles-config';
import { InstanceConfigError } from '@workspace/config-interpolation';
import { type SystemModelCatalogEntry } from '../../models/model-catalog';
import {
  ROLE_NAME_PATTERN,
  parseModelSelector,
} from '../../models/model-selector';
import {
  requireByteExactString,
  requireResolvedNumber,
  resolveNumeric,
} from './primitives';
import { requireCandidateEffort } from './models';

function resolveFailoverCell(
  cell: RawFailoverCell,
  configPath: string,
  env: NodeJS.ProcessEnv,
): FailoverCell {
  if (cell === 'on' || cell === 'off') return cell;

  const threshold = requireResolvedNumber(
    resolveNumeric({
      configPath,
      present: true,
      raw: cell.switchAfterSeconds,
      builtInDefault: null,
      nullable: false,
      min: 1,
      env,
    }),
    configPath,
  );

  return { switchAfterSeconds: threshold };
}

export function resolveFailoverMatrix(
  raw: RawFailoverMatrix | undefined,
  path: string,
  env: NodeJS.ProcessEnv,
): FailoverMatrix {
  const matrix: Partial<
    Record<FailoverOrigin, Partial<Record<FailureGroup, FailoverCell>>>
  > = {};

  for (const origin of ['owner', 'agent'] as const) {
    const groups = raw?.[origin];

    if (groups === undefined) continue;
    const resolvedGroups: Partial<Record<FailureGroup, FailoverCell>> = {};

    for (const group of ['availability', 'access', 'quota'] as const) {
      const cell = groups[group];

      if (cell === undefined) continue;
      resolvedGroups[group] = resolveFailoverCell(
        cell,
        `${path}.${origin}.${group}.switchAfterSeconds`,
        env,
      );
    }

    matrix[origin] = resolvedGroups;
  }

  return matrix;
}

/**
 * Resolve `modelRoles`, preserving file key order. The schema guarantees each
 * role's shape (a closed object with at least one candidate and non-blank
 * strings), so this resolver owns the role-key grammar, the candidate
 * references, and each candidate's effort against the referenced model's
 * declared levels. Candidate `model` and `effort` reach here still
 * uninterpolated, so both resolve through the same token path as `models[].id`
 * before any comparison, and the resolved strings are compared byte-for-byte
 * (never trimmed) against the catalogue id and declared effort levels. A
 * role's primary is its first candidate.
 */

export function resolveModelRoles(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  modelsById: ReadonlyMap<string, SystemModelCatalogEntry>,
): Array<ModelRoleConfig> {
  const roles = raw?.modelRoles;

  if (roles === undefined) return [];

  return Object.entries(roles).map(([name, role]) => {
    // The schema deliberately carries no `propertyNames` here: only the
    // loader can name the offending key, which is the whole fix.
    if (!ROLE_NAME_PATTERN.test(name)) {
      throw new InstanceConfigError(
        `modelRoles.${name}: role name must match ${ROLE_NAME_PATTERN.source}`,
      );
    }

    const scope: RoleCandidateScope = {
      name,
      env,
      modelsById,
      seen: new Set<string>(),
    };

    return {
      name,
      candidates: role.candidates.map((candidate, index) =>
        resolveRoleCandidate(candidate, index, scope),
      ),
      ...(role.allowPaidFallback !== undefined && {
        allowPaidFallback: role.allowPaidFallback,
      }),
      ...(role.failover !== undefined && {
        failover: resolveFailoverMatrix(
          role.failover,
          `modelRoles.${name}.failover`,
          env,
        ),
      }),
    };
  });
}

/** One role's candidate resolution state: the role key its messages name, the
 *  environment its `{env:...}` tokens resolve against, the catalogue its
 *  candidates reference, and the models already taken. */
type RoleCandidateScope = {
  readonly name: string;
  readonly env: NodeJS.ProcessEnv;
  readonly modelsById: ReadonlyMap<string, SystemModelCatalogEntry>;
  readonly seen: Set<string>;
};

/** Validate ONE `modelRoles.<name>.candidates[]` item against the resolved
 *  catalogue, recording it in `scope.seen`, and normalize it to a resolved
 *  candidate. Every message names the candidate's own path, or the catalogue
 *  id it matched, never an unresolved or interpolated token value. */
function resolveRoleCandidate(
  candidate: RawModelRoleCandidate,
  index: number,
  scope: RoleCandidateScope,
): ModelRoleCandidate {
  const candidatePath = `modelRoles.${scope.name}.candidates[${index}]`;

  // The schema only validates the token TEXT, so `model` and `effort` still
  // carry `{env:...}` tokens here: both interpolate exactly as `models[].id`
  // does, and only then meet the resolved catalogue. Neither is trimmed after
  // resolution — catalogue ids and provider-native effort tokens are compared
  // byte-exact, so `" edge "` must not name `edge`.
  const modelId = requireByteExactString(
    `${candidatePath}.model`,
    candidate.model,
    scope.env,
  );

  const effort =
    candidate.effort === undefined
      ? undefined
      : requireByteExactString(
          `${candidatePath}.effort`,
          candidate.effort,
          scope.env,
        );

  const model = scope.modelsById.get(modelId);

  if (model === undefined) {
    throw new InstanceConfigError(
      `${candidatePath}.model: does not reference any configured model`,
    );
  }

  if (scope.seen.has(modelId)) {
    throw new InstanceConfigError(
      `${candidatePath}.model: model "${model.id}" already occurs in @${scope.name}`,
    );
  }

  scope.seen.add(modelId);

  if (effort === undefined) {
    return { modelId };
  }

  return {
    modelId,
    effort: requireCandidateEffort(candidatePath, effort, model),
  };
}

/**
 * Boot-time reference integrity for a nullable pointer setting that must name
 * an entry in some other resolved catalog (`search.chats.embeddingModelId`
 * against `embeddingModels[].id`), or startup fails naming the dangling
 * reference. `null` (unset) is always valid — these pointers are optional.
 */
export function assertReferencesCatalog(
  configPath: string,
  id: string | null,
  ids: ReadonlySet<string>,
  catalogLabel: string,
): void {
  // Never interpolate the resolved id into the message: these pointers
  // support {env:}/{path:} interpolation like any nullable string setting, so
  // a dangling reference here could otherwise leak a resolved secret value
  // (same discipline as InterpolationError — name the path, never the value).
  if (id !== null && !ids.has(id)) {
    throw new InstanceConfigError(
      `${configPath}: does not reference any configured ${catalogLabel}`,
    );
  }
}

/**
 * Boot-time reference integrity for a nullable model selector
 * (`defaults.selector` / `defaults.titleGenerationSelector`): a set selector
 * names either one `models[].id` or `@` plus a configured model role, or
 * startup fails. `null` (unset) is always valid.
 */
export function assertSelectorReferencesCatalog(
  configPath: string,
  selector: string | null,
  modelIds: ReadonlySet<string>,
  roleNames: ReadonlySet<string>,
): void {
  if (selector === null) return;

  const parsed = parseModelSelector(selector);

  const found =
    parsed.kind === 'role'
      ? roleNames.has(parsed.roleName)
      : modelIds.has(parsed.modelId);

  // Same discipline as assertReferencesCatalog: a selector supports
  // {env:}/{path:} interpolation, so name the path, never the value.
  if (!found) {
    throw new InstanceConfigError(
      `${configPath}: does not reference any configured model or model role`,
    );
  }
}
