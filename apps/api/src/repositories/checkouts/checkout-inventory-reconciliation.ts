import {
  type GitWorktreeEntry,
  type GitWorktreeListResult,
} from '@workspace/machine-protocol';

import { type CheckoutSummary } from './checkouts.service';
import {
  type CheckoutWorktreeTreeResponse,
  type CheckoutWorktreeEntry,
  type CheckoutWorktreeObservation,
  discoveredEntry,
  registeredEntry,
} from '../dto/checkouts-worktrees.dto';
import { type ExecutorTarget } from '../../machines/executor-git.service';
import { OWNER_ROUTE } from '../../tools/permissions';
import { type WorkspaceEntryAdmission } from '../../tools/workspace-entry-admission';
import {
  formatMachineLocator,
  isMachineLocator,
  parseMachineLocator,
} from '../../locators/machine-locator';
import { repositoryFailure } from '../registration/failure';

type InventoryAdmission = Pick<WorkspaceEntryAdmission, 'decide'>;

type RegisteredRows = {
  readonly main: CheckoutSummary;
  readonly children: ReadonlyArray<CheckoutSummary>;
};

type ReconcileInput = {
  readonly registered: RegisteredRows;
  readonly target: ExecutorTarget;
  readonly canonical: string;
  readonly listed: Extract<GitWorktreeListResult, { readonly status: 'ok' }>;
  readonly admission: InventoryAdmission;
};

type ObservedEntries = {
  readonly observations: ReadonlyMap<string, CheckoutWorktreeObservation>;
  readonly discovered: ReadonlyArray<CheckoutWorktreeEntry>;
  readonly complete: boolean;
};

type CompletedRows = {
  readonly observations: ReadonlyMap<string, CheckoutWorktreeObservation>;
  readonly complete: boolean;
};

type ObservationContext = {
  readonly input: ReconcileInput;
  readonly rowsByKey: ReadonlyMap<string, CheckoutSummary>;
  readonly canonicalRowsByKey: ReadonlyMap<
    string,
    ReadonlyArray<CheckoutSummary>
  >;
  readonly observations: Map<string, CheckoutWorktreeObservation>;
  readonly discovered: Array<CheckoutWorktreeEntry>;
};

export function reconcile(input: ReconcileInput): CheckoutWorktreeTreeResponse {
  const { registered, canonical } = input;
  const registeredRows = [registered.main, ...registered.children];
  const observed = observeEntries(input, registeredRows);

  const completed = completeRegisteredRows(
    input,
    registeredRows,
    observed.observations,
    observed.complete,
  );

  const mainEntry = registeredEntry(
    registered.main,
    completed.observations.get(registered.main.id) ?? { state: 'unknown' },
  );

  const entries = registered.children.map((row) =>
    registeredEntry(
      row,
      completed.observations.get(row.id) ?? { state: 'unknown' },
    ),
  );

  return {
    main: mainEntry,
    entries: [...entries, ...observed.discovered],
    mainRoot: canonical,
    observedAt: input.listed.observedAt,
    expiresAt: input.listed.expiresAt,
    complete: completed.complete,
  };
}

function observeEntries(
  input: ReconcileInput,
  registeredRows: ReadonlyArray<CheckoutSummary>,
): ObservedEntries {
  const rowsByKey = new Map(
    registeredRows.map((row) => [checkoutKey(row), row]),
  );

  const canonicalRowsByKey = new Map<string, Array<CheckoutSummary>>();

  for (const row of registeredRows) {
    if (
      row.kind !== 'worktree' ||
      row.ownerUserId !== input.registered.main.ownerUserId ||
      row.repositoryId !== input.registered.main.repositoryId ||
      row.parentCheckoutId !== input.registered.main.id ||
      row.executorId !== input.target.executorId
    )
      continue;

    const key = checkoutKey(row);
    const candidates = canonicalRowsByKey.get(key) ?? [];

    candidates.push(row);
    canonicalRowsByKey.set(key, candidates);
  }

  const observations = new Map<string, CheckoutWorktreeObservation>();
  const discovered: Array<CheckoutWorktreeEntry> = [];

  let complete = input.listed.complete;

  for (const entry of input.listed.worktrees) {
    complete =
      observeEntry(
        {
          input,
          rowsByKey,
          canonicalRowsByKey,
          observations,
          discovered,
        },
        entry,
      ) && complete;
  }

  return { observations, discovered, complete };
}

function observeEntry(
  context: ObservationContext,
  entry: GitWorktreeEntry,
): boolean {
  const { input, rowsByKey, observations, discovered } = context;
  const entryMachine = machineName(entry.path) ?? input.target.executorId;
  const key = `${entryMachine}\u0000${entry.path}`;

  const row =
    rowsByKey.get(key) ?? canonicalRegisteredRow(context, entry, entryMachine);

  const denied =
    input.admission.decide(entry.path, OWNER_ROUTE).decision === 'reject' ||
    input.admission.decide(entry.canonicalPath, OWNER_ROUTE).decision ===
      'reject';

  if (denied) {
    if (row === input.registered.main) {
      throw repositoryFailure(
        'permission_denied',
        'The host access policy does not allow this path.',
      );
    }

    if (row !== undefined)
      observations.set(row.id, { state: 'permission_denied' });

    return false;
  }

  const observation = observationOf(entry);

  if (row === undefined) {
    const discoveredObservation = toDiscoveredObservation(observation);

    if (discoveredObservation !== undefined)
      discovered.push(discoveredEntry(discoveredObservation));
  } else {
    observations.set(row.id, observation);
  }

  return entry.pathState !== 'unknown';
}

function canonicalRegisteredRow(
  context: ObservationContext,
  entry: GitWorktreeEntry,
  entryMachine: string,
): CheckoutSummary | undefined {
  const canonicalMachine =
    machineName(entry.canonicalPath) ?? context.input.target.executorId;

  if (
    entryMachine !== context.input.target.executorId ||
    canonicalMachine !== entryMachine
  )
    return undefined;

  const candidates =
    context.canonicalRowsByKey.get(
      `${canonicalMachine}\u0000${entry.canonicalPath}`,
    ) ?? [];

  return candidates.length === 1 ? candidates[0] : undefined;
}

function toDiscoveredObservation(
  observation: CheckoutWorktreeObservation,
):
  | Exclude<
      CheckoutWorktreeEntry,
      { readonly kind: 'registered' }
    >['observation']
  | undefined {
  if (
    observation.state === 'observed' ||
    observation.state === 'directory_missing'
  )
    return observation;

  if (
    observation.state !== 'unknown' ||
    observation.path === undefined ||
    observation.locked === undefined ||
    observation.prunable === undefined ||
    observation.pathState === undefined
  )
    return undefined;

  return {
    state: 'unknown',
    path: observation.path,
    locked: observation.locked,
    prunable: observation.prunable,
    pathState: observation.pathState,
  };
}

function completeRegisteredRows(
  input: ReconcileInput,
  registeredRows: ReadonlyArray<CheckoutSummary>,
  initial: ReadonlyMap<string, CheckoutWorktreeObservation>,
  complete: boolean,
): CompletedRows {
  const observations = new Map(initial);

  for (const row of registeredRows) {
    if (observations.has(row.id)) continue;

    if (
      input.admission.decide(storedPath(row), OWNER_ROUTE).decision === 'reject'
    ) {
      complete = false;
      observations.set(row.id, { state: 'permission_denied' });
    }
  }

  for (const row of registeredRows) {
    if (observations.has(row.id)) continue;

    const state = complete ? 'git_registration_missing' : 'unknown';

    observations.set(row.id, { state });
  }

  return { observations, complete };
}

function observationOf(entry: GitWorktreeEntry): CheckoutWorktreeObservation {
  if (entry.pathState === 'missing') {
    return {
      state: 'directory_missing',
      path: entry.path,
      branch: entry.branch,
      head: entry.head,
      locked: entry.locked,
      prunable: entry.prunable,
      pathState: 'missing',
    };
  }

  if (entry.pathState === 'unknown') {
    return {
      state: 'unknown',
      path: entry.path,
      locked: entry.locked,
      prunable: entry.prunable,
      pathState: 'unknown',
    };
  }

  return {
    state: 'observed',
    path: entry.path,
    branch: entry.branch,
    head: entry.head,
    locked: entry.locked,
    prunable: entry.prunable,
    pathState: 'present',
  };
}

function checkoutKey(row: CheckoutSummary): string {
  return `${row.executorId}\u0000${storedPath(row)}`;
}

function storedPath(row: CheckoutSummary): string {
  if (isMachineLocator(row.path)) {
    const parsed = parseMachineLocator(row.path);

    if (parsed.kind === 'path') {
      return formatMachineLocator(parsed.name, parsed.path) ?? row.path;
    }
  }

  return formatMachineLocator(row.executorId, row.path) ?? row.path;
}

function machineName(value: string): string | undefined {
  const parsed = parseMachineLocator(value);

  return parsed.kind === 'path' ? parsed.name : undefined;
}
