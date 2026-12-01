import type { NativeDisplayOptions, RequestEnvelope } from "./types";
import type { ExecutionPathAck } from "./generated/stead/machine/v1/execution_path_pb";

export type GitRepositoryRemote = {
  readonly name: string;
  readonly url: string;
};

/**
 * A git refusal or failure. `invalid_input` is refused before git starts, and
 * carries the reason. `copy_failed` is a failed environment copy after the
 * worktree exists, and carries a fixed reason phrase plus at most one bounded
 * relative path, never standard error. Other types carry bounded, redacted
 * standard error, empty when no process started. On a Machine, each
 * registered-root prefix in that text is a locator by the time it arrives.
 */
export type GitFailure =
  | {
      readonly status: "error";
      readonly type: "invalid_input" | "copy_failed";
      readonly message: string;
    }
  | {
      readonly status: "error";
      readonly type:
        | "not_a_repository"
        | "timed_out"
        | "git_failed"
        | "no_repository_in_root"
        | "root_missing"
        | "git_entry_changed"
        | "outside_registered_root"
        | "output_bound"
        | "worktree_mount_present"
        | "removal_protection_conflict"
        | "busy";
      /** Empty when the failure came from no git process. */
      readonly stderr: string;
    };

/** `git.inspect`: every path field is a locator on a Machine and an absolute
 *  host path locally. */
export type GitInspectParams = {
  readonly envelope: RequestEnvelope;
  readonly path: string;
  readonly options: NativeDisplayOptions;
};

export type GitInspectSuccess = {
  readonly status: "ok";
  readonly toplevel: string;
  readonly commonDir: string;
  readonly linked: boolean;
  readonly mainWorktree: string | null;
  readonly remotes: ReadonlyArray<GitRepositoryRemote>;
  readonly branch: string | null;
  readonly head: string | null;
};

export type GitInspectResult = GitInspectSuccess | GitFailure;

/** `git.locate`: the nearest `.git` entry at or above `path`, found by a stat
 *  walk that starts no git process. */
export type GitLocateParams = {
  readonly envelope: RequestEnvelope;
  readonly path: string;
  readonly options: NativeDisplayOptions;
};

export type GitLocateSuccess = {
  readonly status: "ok";
  readonly gitEntry: string;
  readonly kind: "directory" | "file";
};

export type GitLocateResult = GitLocateSuccess | GitFailure;

/** `git.state`: the observed state of the repository whose entry was located. */
export type GitStateParams = {
  readonly envelope: RequestEnvelope;
  readonly path: string;
  readonly gitEntry: string;
  /** The most changed and submodule paths the result lists. */
  readonly limit: number;
  readonly submodules: "skip" | "check";
  readonly timeoutMs?: number;
  readonly options: NativeDisplayOptions;
};

export type GitStateSuccess = {
  readonly status: "ok";
  /** The absolute directory that holds the git entry. */
  readonly toplevel: string;
  /** The requested path relative to `toplevel`: posix, empty when equal. */
  readonly rootRelative: string;
  /** `null` when HEAD is detached. */
  readonly branch: string | null;
  readonly detached: boolean;
  /** The full commit id; `null` on an unborn branch. */
  readonly head: string | null;
  readonly upstream: {
    readonly name: string;
    readonly gone: boolean;
    readonly ahead: number | null;
    readonly behind: number | null;
    /** ISO UTC time of the upstream ref's last reflog entry. */
    readonly updatedAt: string | null;
  } | null;
  readonly operation: {
    readonly kind:
      | "merge"
      | "rebase"
      | "am"
      | "cherry-pick"
      | "revert"
      | "bisect";
    readonly step?: number;
    readonly total?: number;
  } | null;
  readonly counts: {
    readonly staged: number;
    readonly unstaged: number;
    readonly untracked: number;
    readonly conflicted: number;
  };
  readonly entries: ReadonlyArray<{
    /** Two characters: porcelain `.` is a space, untracked is `??`. */
    readonly xy: string;
    /** Root-relative posix path; may start with `../`. */
    readonly path: string;
    /** The root-relative source of a rename. */
    readonly from?: string;
  }>;
  /** Changed and submodule paths the result does not list. */
  readonly omitted: number;
  readonly submodules: ReadonlyArray<string>;
  readonly commits: ReadonlyArray<{
    readonly short: string;
    readonly subject: string;
  }>;
  /** Raw URLs; the hub normalizes them. */
  readonly remotes: ReadonlyArray<GitRepositoryRemote>;
};

export type GitStateResult = GitStateSuccess | GitFailure;

/** `git.worktreeAdd`: a new worktree of `source` on a new branch. */
export type GitWorktreeAddParams = {
  readonly envelope: RequestEnvelope;
  readonly source: string;
  readonly branch: string;
  /** The commit-ish the branch starts from; absent means the source's HEAD. */
  readonly baseRef?: string;
  /**
   * The selected Checkout root whose `.worktreeinclude` files the daemon copies
   * into the new worktree. Distinct from `source`, the main Checkout.
   */
  readonly copySource: string;
  readonly directory: string;
  /** Private daemon proof for the main checkout path. */
  readonly sourceUse: Pick<ExecutionPathAck, "epoch" | "evidenceId">;
  /** Private daemon proof for the selected copy-source path. */
  readonly copySourceUse: Pick<ExecutionPathAck, "epoch" | "evidenceId">;
  /** Private daemon proof for the destination path, admitted as a file/missing path. */
  readonly destinationUse: Pick<ExecutionPathAck, "epoch" | "evidenceId">;
  readonly options: NativeDisplayOptions;
};

export type GitWorktreeAddSuccess = {
  readonly status: "ok";
  readonly path: string;
  readonly branch: string;
  /** The commit the new worktree's HEAD names. */
  readonly head: string;
};

export type GitWorktreeAddResult = GitWorktreeAddSuccess | GitFailure;

/** One observed worktree, whether registered or discovered by the owner catalog. */
export type GitWorktreeEntry = {
  readonly path: string;
  /** Canonical target, or canonical deepest existing ancestor plus missing suffix. */
  readonly canonicalPath: string;
  /** `null` on a detached worktree. */
  readonly branch: string | null;
  readonly head: string | null;
  readonly locked: boolean;
  readonly prunable: boolean;
  /** Filesystem evidence for the listed path. */
  readonly pathState: "present" | "missing" | "unknown";
};

/** `git.worktreeList`: every worktree of `source`, its main tree first. */
export type GitWorktreeListParams = {
  readonly envelope: RequestEnvelope;
  readonly source: string;
  readonly options: NativeDisplayOptions;
};

export type GitWorktreeListResult =
  | {
      readonly status: "ok";
      /** Canonical main checkout path verified against Git's first entry. */
      readonly mainRoot: string;
      /** ISO timestamp captured when this observation completed. */
      readonly observedAt: string;
      /** ISO timestamp at which this observation expires. */
      readonly expiresAt: string;
      /** False when one or more listed entries were denied or unclassifiable. */
      readonly complete: boolean;
      readonly worktrees: ReadonlyArray<GitWorktreeEntry>;
    }
  | GitFailure;

/** `git.worktreeRemove`: one explicitly prepared worktree removal. */
export type GitWorktreeRemoveParams = {
  readonly envelope: RequestEnvelope;
  readonly path: string;
  readonly operationId: string;
  readonly force: boolean;
  readonly removalGuard: {
    readonly epoch: string;
    readonly evidenceId: string;
  };
  readonly options: NativeDisplayOptions;
};

export type GitWorktreeRemoveResult = { readonly status: "ok" } | GitFailure;

/** A read-only receipt for one previously requested worktree removal. */
export type GitWorktreeRemovalOutcome =
  | { readonly status: "unknown" }
  | { readonly status: "pending" }
  | { readonly status: "succeeded" }
  | { readonly status: "failed"; readonly failure: GitFailure };

/** Fresh filesystem and Git-registration evidence for one removal target. */
export type GitWorktreeRemovalInspection =
  | {
      readonly status: "ok";
      readonly directory: "present" | "missing" | "unknown";
      readonly registration: "present" | "missing" | "unknown";
    }
  | GitFailure;
