import { Inject, Injectable } from '@nestjs/common';
import {
  type GitFailure,
  type GitWorktreeEntry,
  type GitWorktreeListResult,
} from '@workspace/machine-protocol';

import { type CheckoutSummary, CheckoutsService } from './checkouts.service';
import {
  notFound,
  repositoryFailure,
  type RepositoryFailureCode,
} from './failure';
import {
  CheckoutWorktreeTreeResponse,
  type CheckoutWorktreeEntry,
  type CheckoutWorktreeObservation,
  discoveredEntry,
  registeredEntry,
} from './dto/checkouts-worktrees.dto';
import {
  ExecutorGit,
  type ExecutorGitCallOptions,
  type ExecutorTarget,
} from '../machines/executor-git.service';
import {
  ExecutorGitError,
  type ExecutorGitErrorCode,
} from '../machines/executor-git-error';
import { type AdmissionMode, OWNER_ROUTE } from '../tools/permissions/admit';
import { WorkspaceEntryAdmission } from '../tools/permissions/workspace-entry-admission';
import {
  formatMachineLocator,
  isMachineLocator,
  parseMachineLocator,
} from '../machines/machine-locator';

export const CHECKOUT_INVENTORY_DEADLINE_MS = 5000;

type InventoryExecutor = Pick<
  ExecutorGit,
  'locate' | 'address' | 'canonical' | 'worktreeList'
>;

type InventoryAdmission = Pick<
  WorkspaceEntryAdmission,
  'allowsTool' | 'decide'
>;

export type CheckoutInventoryReadOptions = {
  readonly signal?: AbortSignal;
};

type Deadline = {
  readonly signal: AbortSignal;
  readonly budgetMs: () => number;
  readonly timeout: Promise<never>;
  readonly cleanup: () => void;
};

type RegisteredRows = {
  readonly main: CheckoutSummary;
  readonly children: ReadonlyArray<CheckoutSummary>;
};

type PreparedRead = {
  readonly registered: RegisteredRows;
  readonly target: ExecutorTarget;
  readonly canonical: string;
};

type ReconcileInput = PreparedRead & {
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
  readonly observations: Map<string, CheckoutWorktreeObservation>;
  readonly discovered: Array<CheckoutWorktreeEntry>;
};

const EXECUTOR_FAILURES = {
  invalid_path: {
    code: 'invalid_path',
    message: 'The checkout path is invalid.',
  },
  not_a_directory: {
    code: 'not_a_directory',
    message: 'The checkout path is not a directory.',
  },
  executor_unavailable: {
    code: 'executor_unavailable',
    message: 'The executor is unavailable.',
  },
  machine_unavailable: {
    code: 'machine_unavailable',
    message: 'The Machine is unavailable.',
  },
  machine_identity_mismatch: {
    code: 'machine_identity_mismatch',
    message: 'The Machine identity does not match its configured identity.',
  },
  machine_update_required: {
    code: 'machine_update_required',
    message: 'The Machine daemon requires an update.',
  },
  path_not_registered: {
    code: 'permission_denied',
    message: 'The host access policy does not allow this path.',
  },
  permission_denied: {
    code: 'permission_denied',
    message: 'The host access policy does not allow this path.',
  },
  git_failed: {
    code: 'git_failed',
    message: 'The worktree inventory failed on the Machine.',
  },
} satisfies Record<
  ExecutorGitErrorCode,
  { readonly code: RepositoryFailureCode; readonly message: string }
>;

@Injectable()
export class CheckoutInventoryService {
  constructor(
    @Inject(CheckoutsService)
    private readonly checkouts: Pick<CheckoutsService, 'listCheckouts'>,
    @Inject(ExecutorGit)
    private readonly executors: InventoryExecutor,
    @Inject(WorkspaceEntryAdmission)
    private readonly admission: InventoryAdmission,
  ) {}

  async read(
    ownerUserId: string,
    checkoutId: string,
    options: CheckoutInventoryReadOptions = {},
  ): Promise<CheckoutWorktreeTreeResponse> {
    const deadline = createDeadline(options.signal);

    try {
      return await Promise.race([
        this.readWithinDeadline(ownerUserId, checkoutId, deadline),
        deadline.timeout,
      ]);
    } finally {
      deadline.cleanup();
    }
  }

  private async readWithinDeadline(
    ownerUserId: string,
    checkoutId: string,
    deadline: Deadline,
  ): Promise<CheckoutWorktreeTreeResponse> {
    try {
      const prepared = await this.prepareRead(
        ownerUserId,
        checkoutId,
        deadline,
      );

      const listed = await this.listInventory(prepared, deadline);

      return reconcile({ ...prepared, listed, admission: this.admission });
    } catch (error) {
      if (deadline.signal.aborted) throw error;

      if (error instanceof ExecutorGitError) {
        throw executorFailure(error);
      }

      throw error;
    }
  }

  private async prepareRead(
    ownerUserId: string,
    checkoutId: string,
    deadline: Deadline,
  ): Promise<PreparedRead> {
    const rows = await this.checkouts.listCheckouts(ownerUserId);
    const main = rows.find((row) => row.id === checkoutId);

    if (main === undefined) throw notFound();

    if (main.kind !== 'main') {
      throw repositoryFailure(
        'invalid_path',
        'A linked checkout does not own a worktree inventory.',
      );
    }

    const registered = {
      main,
      children: rows.filter(
        (row) => row.parentCheckoutId === main.id && row.kind === 'worktree',
      ),
    } satisfies RegisteredRows;

    const target = this.executors.locate(main.path, main.executorId);

    if (!this.admission.allowsTool()) {
      throw repositoryFailure(
        'tool_not_allowed',
        'enter_workspace is not in tools.allowed, so this path may not be inspected.',
      );
    }

    const submitted = this.executors.address(target, target.path);
    const canonical = await this.canonicalPath(target, submitted, deadline);

    return { registered, target, canonical };
  }

  private async canonicalPath(
    target: ExecutorTarget,
    submitted: string,
    deadline: Deadline,
  ): Promise<string> {
    requireAllowed(this.admission, submitted);

    const canonical = await this.executors.canonical(
      target,
      submitted,
      callOptions(deadline),
    );

    if (canonical !== submitted) requireAllowed(this.admission, canonical);

    if (canonical !== submitted) {
      throw repositoryFailure(
        'git_failed',
        'The registered main checkout root changed while it was being read.',
      );
    }

    return canonical;
  }

  private async listInventory(
    prepared: PreparedRead,
    deadline: Deadline,
  ): Promise<Extract<GitWorktreeListResult, { readonly status: 'ok' }>> {
    const listed = await this.executors.worktreeList(
      prepared.target,
      prepared.canonical,
      callOptions(deadline),
    );

    if (listed.status === 'error') throw inventoryFailure(listed);

    if (listed.mainRoot !== prepared.canonical) {
      throw repositoryFailure(
        'git_failed',
        'The Git worktree inventory root changed while it was being read.',
      );
    }

    if (
      listed.worktrees[0]?.path !== prepared.canonical ||
      listed.worktrees[0]?.canonicalPath !== prepared.canonical ||
      listed.worktrees[0]?.pathState !== 'present'
    ) {
      throw repositoryFailure(
        'git_failed',
        'The worktree inventory failed on the Machine.',
      );
    }

    return listed;
  }
}

function createDeadline(input: AbortSignal | undefined): Deadline {
  const controller = new AbortController();

  const signal =
    input === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, input]);

  const startedAt = Date.now();

  const timeout = Promise.withResolvers<never>();

  const timer = setTimeout(() => {
    const failure = repositoryFailure(
      'git_failed',
      'The Git worktree inventory exceeded its five-second deadline.',
    );

    timeout.reject(failure);
    controller.abort(failure);
  }, CHECKOUT_INVENTORY_DEADLINE_MS);

  const onAbort = () => {
    if (input?.aborted === true) {
      const reason = new Error('The request was aborted.');

      timeout.reject(reason);
      controller.abort(reason);
    }
  };

  if (input?.aborted === true) onAbort();
  else input?.addEventListener('abort', onAbort, { once: true });

  return {
    signal,
    budgetMs: () =>
      Math.max(1, CHECKOUT_INVENTORY_DEADLINE_MS - (Date.now() - startedAt)),
    timeout: timeout.promise,
    cleanup: () => {
      clearTimeout(timer);
      input?.removeEventListener('abort', onAbort);
    },
  };
}

function callOptions(deadline: Deadline): ExecutorGitCallOptions {
  return { signal: deadline.signal, budgetMs: deadline.budgetMs() };
}

function requireAllowed(
  admission: InventoryAdmission,
  path: string,
  mode: AdmissionMode = OWNER_ROUTE,
): void {
  if (admission.decide(path, mode).decision === 'reject') {
    throw repositoryFailure(
      'permission_denied',
      'The host access policy does not allow this path.',
    );
  }
}

function inventoryFailure(failure: GitFailure) {
  switch (failure.type) {
    case 'busy':
      return repositoryFailure(
        'worktree_inventory_busy',
        'The Machine is already serving its worktree listing limit.',
      );
    case 'output_bound':
      return repositoryFailure(
        'worktree_inventory_limit',
        'The worktree inventory exceeded its result limit.',
      );
    default:
      return repositoryFailure(
        'git_failed',
        'The worktree inventory failed on the Machine.',
      );
  }
}

function executorFailure(error: ExecutorGitError) {
  const failure = EXECUTOR_FAILURES[error.code];

  return repositoryFailure(failure.code, failure.message);
}

function reconcile(input: ReconcileInput): CheckoutWorktreeTreeResponse {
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

  const observations = new Map<string, CheckoutWorktreeObservation>();
  const discovered: Array<CheckoutWorktreeEntry> = [];

  let complete = input.listed.complete;

  for (const entry of input.listed.worktrees) {
    complete =
      observeEntry({ input, rowsByKey, observations, discovered }, entry) &&
      complete;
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
  const row = rowsByKey.get(key);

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
