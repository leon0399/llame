import type { PathsListParams, PathsListResult } from "./paths";
import type { JsonValue } from "./json-types";
import type {
  GitInspectParams,
  GitInspectResult,
  GitLocateParams,
  GitLocateResult,
  GitStateParams,
  GitStateResult,
  GitWorktreeAddParams,
  GitWorktreeAddResult,
  GitWorktreeListParams,
  GitWorktreeListResult,
  GitWorktreeRemoveParams,
  GitWorktreeRemoveResult,
} from "./git-types";

/** The hub's active trace, in the `sentry-trace` and `baggage` header
 *  formats, so the daemon's work joins the trace that asked for it. */
export type RequestTrace = {
  readonly sentryTrace: string;
  readonly baggage?: string;
};

/** The relative time budget and the durable identity a request carries. The
 *  daemon measures `budgetMs` from receipt on its own monotonic clock. */
export type RequestEnvelope = {
  readonly runId?: string;
  readonly attemptId?: string;
  readonly toolCallId?: string;
  readonly deliverySeq?: number;
  readonly budgetMs: number;
  readonly trace?: RequestTrace;
};

/** Private Run-native path proof, built by the trusted execution boundary. */
export type ExecutionPathAckValue = {
  readonly epoch: string;
  readonly evidenceId: string;
};

export type HelloParams = {
  readonly protocolVersion: number;
  readonly hubVersion: string;
};

export type MachineRootDisk = {
  readonly root: string;
  /** Total bytes of the filesystem holding the root; null when statfs failed. */
  readonly totalBytes: number | null;
};

export type MachineFacts = {
  readonly os: string; // os.platform(), e.g. "linux"
  readonly arch: string; // os.arch(), e.g. "x64"
  readonly kernel: string; // os.release()
  readonly cpuCount: number; // os.availableParallelism()
  readonly totalMemoryBytes: number; // os.totalmem()
  /** One entry per registered root, in the same order as `roots`. */
  readonly rootDisks: ReadonlyArray<MachineRootDisk>;
};

export type HelloResult = {
  readonly protocolVersion: number;
  readonly daemonVersion: string;
  readonly roots: ReadonlyArray<string>;
  /** Lowercase UUID v4 text, persisted in this Machine's config directory. */
  readonly instanceId: string;
  /** 12 lowercase hex chars of the shipped bundle's sha256, or "unknown". */
  readonly buildId: string;
  readonly facts: MachineFacts;
};

/** The handshake refusal: both versions travel so the hub can report them. */
export type IncompatibleVersionData = {
  readonly code: "incompatible_version";
  readonly hubProtocolVersion: number;
  readonly daemonProtocolVersion: number;
};

export type FsStatKind = "file" | "directory" | "other" | "missing";

export type FsStatParams = {
  readonly envelope: RequestEnvelope;
  readonly path: string;
};

export type FsStatResult = {
  readonly kind: FsStatKind;
  readonly size?: number;
  /** Canonical path inside the roots; the hub renders its locator. */
  readonly realPath?: string;
  readonly isLink: boolean;
};

export type FsListEntryKind = "file" | "directory" | "link" | "other";

export type FsListEntry = {
  readonly name: string;
  readonly kind: FsListEntryKind;
};

export type FsListParams = {
  readonly envelope: RequestEnvelope;
  readonly path: string;
  readonly executionPathAck?: ExecutionPathAckValue;
};

export type FsListResult =
  | {
      readonly entries: ReadonlyArray<FsListEntry>;
      /** Every entry the directory holds, of which `entries` may be a head. */
      readonly totalCount: number;
      readonly truncated: boolean;
    }
  | NativeFailureResult;

/** What the hub supplies so every rendered path can be a locator; the daemon
 *  never invents the `machine://` spelling itself. */
export type NativeDisplayOptions = {
  readonly displayPrefix: string;
  readonly selector?: string;
  readonly reserveCodeUnits?: number;
};

export type FsReadParams = {
  readonly envelope: RequestEnvelope;
  readonly path: string;
  readonly options: NativeDisplayOptions;
  readonly executionPathAck?: ExecutionPathAckValue;
};

/** The failure vocabulary of `@workspace/native-file-tools`; a refusal is a
 *  result, never a protocol error. */
export type NativeFailureType =
  | "invalid_path"
  | "invalid_selector"
  | "not_found"
  | "not_regular_file"
  | "invalid_utf8"
  | "invalid_input"
  | "file_exists"
  | "old_text_not_found"
  | "old_text_ambiguous"
  | "outcome_unknown"
  | "executor_unavailable"
  | "directory_too_large"
  | "representation_too_large"
  | "media_too_large"
  | "unsupported_media_type";

export type NativeLineRange = {
  readonly startLine: number;
  readonly endLine: number;
};

export type NativeFailureResult = {
  readonly status: "error";
  readonly type: NativeFailureType;
  readonly message: string;
  readonly count?: number;
};

export type NativeFileReadResult = {
  readonly status: "success";
  readonly kind: "file" | "directory";
  readonly path: string;
  readonly realPath?: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly nextOffset?: number;
  /** The source's line count, when the daemon knows it. Absent on a daemon
   *  that predates the field, on an outline, and past the count bound. */
  readonly lineCount?: number;
  /** Every entry the listed level holds, of which `content` may be a page. */
  readonly entryCount?: number;
  /** The read's representation. Absent on a daemon that predates the field,
   *  and read as `text`. */
  readonly representation?: "text" | "raw" | "outline";
  readonly requestedRange?: NativeLineRange | null;
  readonly shownRange?: NativeLineRange | null;
  readonly requestedRanges?: ReadonlyArray<NativeLineRange>;
  readonly shownRanges?: ReadonlyArray<NativeLineRange>;
};

/** The local media shape, part of the shared read contract. `fs.read` never
 *  produces it: image and PDF bytes travel through `fs.bytes`. */
export type NativeMediaReadResult = {
  readonly status: "success";
  readonly kind: "image" | "pdf";
  readonly mediaType: string;
  readonly path: string;
  readonly realPath?: string;
};

export type FsReadResult =
  | NativeFileReadResult
  | NativeMediaReadResult
  | NativeFailureResult;

export type FsMutateParams = {
  readonly envelope: RequestEnvelope;
  readonly path: string;
  readonly options: NativeDisplayOptions;
  readonly oldText: string;
  readonly newText: string;
  readonly executionPathAck?: ExecutionPathAckValue;
};

export type FsWriteParams = {
  readonly envelope: RequestEnvelope;
  readonly path: string;
  readonly options: NativeDisplayOptions;
  readonly content: string;
  readonly replace?: boolean;
  readonly executionPathAck?: ExecutionPathAckValue;
};

/** Display-only data for the owner UI: the exact replaced and replacement
 *  text with the post-edit line the region starts at. Never rendered for the
 *  model. Absent on a daemon that predates the field. */
export type NativeMutationDisplay = {
  /** The post-edit line the region starts at, which only the daemon that ran
   *  the edit can compute. */
  readonly startLine: number;
  /** The replaced and replacement text. A daemon answers with the start line
   *  alone: the hub holds both strings in the call and rebuilds them, so a
   *  large replacement crosses one frame once instead of twice. */
  readonly oldText?: string;
  readonly newText?: string;
};

export type NativeMutationResult = {
  readonly status: "success";
  readonly operation: "edit" | "write";
  readonly path: string;
  readonly created?: true;
  readonly replaced?: true;
  readonly replacements?: 1;
  /** The numbered post-edit region of an edit. Absent on a write, and on a
   *  daemon that predates the field. */
  readonly content?: string;
  readonly shownRange?: NativeLineRange | null;
  readonly truncated?: boolean;
  /** The daemon's own bound cut the region. The hub's result cap overwrites
   *  `truncated` but never this field, so a rendering can name a bound cut
   *  without claiming the cap's. Absent on a daemon that predates the field. */
  readonly cut?: boolean;
  /** The written or post-edit source's line count. Absent on a daemon that
   *  predates the field. */
  readonly lineCount?: number;
  /** An edit's `@@ replacement at line N @@` text, which only a daemon that
   *  predates `display` sends. The hub keeps it on the mapped legacy edit
   *  because the owner UI numbers such a part from its header. Never rendered
   *  for the model. */
  readonly diff?: string;
  readonly display?: NativeMutationDisplay;
};

export type FsMutateResult = NativeMutationResult | NativeFailureResult;

export type FsBytesParams = {
  readonly envelope: RequestEnvelope;
  readonly path: string;
  readonly executionPathAck?: ExecutionPathAckValue;
};

export type FsBytesChunk = {
  readonly seq: number;
  readonly data: string;
};

export type FsBytesResult =
  | { readonly size: number; readonly mediaType: string }
  | NativeFailureResult;

/** Operator bounds remaining for the call. A `null` value leaves that
 *  operator bound unset. The lower-level SearchFiles RPC batches each reply
 *  within the remaining file bound and the page's file limit. */
export type FsGrepBounds = {
  readonly files: number | null;
  readonly entries: number | null;
  readonly bytes: number | null;
  /** Largest file the daemon searches, by announced and read size. */
  readonly fileBytes: number | null;
  readonly deadlineMs: number;
  readonly limit: number;
  readonly pageUnits: number;
  /** Whether the call already progressed in an earlier segment or scope. */
  readonly progressed: boolean;
};

export type FsGrepParams = {
  readonly envelope: RequestEnvelope;
  /** The absolute literal prefix; the daemon resolves it through its roots. */
  readonly path: string;
  /** The glob text from the first glob segment onward. */
  readonly globSuffix?: string;
  readonly patterns: ReadonlyArray<string>;
  readonly literal: boolean;
  readonly ignoreCase: boolean;
  /** The daemon's own page key, issued for the same search inputs. */
  readonly cursor?: string;
  readonly bounds: FsGrepBounds;
  readonly executionPathAck?: ExecutionPathAckValue;
};

/** The skips a walk counts, by kind; the same vocabulary as the local walk. */
export type FsGrepWarningKind =
  | "binary"
  | "invalid_utf8"
  | "oversized"
  | "unreadable"
  | "link"
  | "file_bound"
  | "entry_bound"
  | "byte_bound"
  | "artifact_bound"
  | "deadline";

export type FsGrepWarning = {
  readonly kind: FsGrepWarningKind;
  readonly count: number;
};

export type FsGrepConsumed = {
  readonly files: number;
  readonly entries: number;
  readonly bytes: number;
};

/** Directories an ignore rule excluded, relative to the request's prefix. */
export type FsGrepIgnored = {
  readonly paths: ReadonlyArray<string>;
  /** More directories were excluded than the daemon recorded. */
  readonly atLeast: boolean;
};

/** One passage named relative to the request's prefix, never by host path. */
export type FsGrepPassage = {
  /** `'/'-separated`, relative to the prefix; empty when the prefix is the file. */
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
  readonly matches: ReadonlyArray<number>;
  readonly truncated?: true;
  /**
   * The passage is its file's twentieth, by the file's own passage order. The
   * hub needs the absolute position: it counts no passages of its own, so a
   * page that starts mid-file would otherwise lose the marker.
   */
  readonly capped?: true;
  /**
   * The page cut this passage at a line boundary, so `endLine` is the last
   * line it emitted rather than the passage's own end. A resume continues the
   * rest of the passage from that line.
   */
  readonly cut?: true;
};

export type FsGrepSuccess = {
  readonly ok: true;
  readonly results: ReadonlyArray<FsGrepPassage>;
  readonly complete: boolean;
  /** The daemon's next page key, opaque to the hub. */
  readonly cursor?: string;
  readonly warnings: ReadonlyArray<FsGrepWarning>;
  readonly consumed: FsGrepConsumed;
  /** Whether the daemon walk got past the point the call started at. */
  readonly progressed: boolean;
  /**
   * The file a bound stopped the daemon walk inside before any progress,
   * relative to the request's prefix; the next call does not open it again.
   */
  readonly unfinished?: string;
  /**
   * The directories an ignore rule excluded, relative to the request's prefix;
   * the hub spells each as a scope after its own `read` filter.
   */
  readonly ignored?: FsGrepIgnored;
};

export type FsGrepResult = FsGrepSuccess | NativeFailureResult;

export type ProcBashParams = {
  readonly envelope: RequestEnvelope;
  readonly command: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
};

/** The managed bash result; a non-zero exit is this result, not a protocol
 *  error. `wallTimeMs` is optional: a daemon that predates it reports none. */
export type ProcBashResult =
  | {
      readonly status: "success" | "error";
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
      readonly truncated: boolean;
      readonly wallTimeMs?: number;
    }
  | {
      readonly status: "error";
      readonly type: "timed_out";
      readonly durationMs: number;
      /** Spawn to stop as the daemon measured it; absent when none started. */
      readonly wallTimeMs?: number;
      readonly stdout: string;
      readonly stderr: string;
      readonly truncated: boolean;
    }
  | {
      readonly status: "error";
      readonly type: "outcome_unknown";
      readonly attemptId: string;
      readonly message: string;
    }
  | {
      readonly status: "error";
      readonly type: "unavailable" | "boundary_missing" | "cancelled";
      readonly message: string;
    };

export type McpTransportKind = "stdio" | "http";

export type McpServerState = "available" | "unavailable";

export type McpServerEntry = {
  readonly name: string;
  /** Absent when the entry never resolved far enough to name its transport:
   *  the Machine read the declaration but, for example, an `{env:…}` token was
   *  unset there, so only `state: "unavailable"` and its diagnostic are known. */
  readonly transport?: McpTransportKind;
  readonly state: McpServerState;
  readonly diagnostic?: string;
};

export type McpServersParams = {
  readonly envelope: RequestEnvelope;
  readonly root: string;
};

export type McpServersResult = {
  readonly servers: ReadonlyArray<McpServerEntry>;
};

export type McpOpenParams = {
  readonly envelope: RequestEnvelope;
  readonly root: string;
  readonly server: string;
};

export type McpOpenResult = {
  readonly protectedValues: ReadonlyArray<string>;
};

export type McpMessageNotification = { readonly message: JsonValue };

export type McpStderrNotification = { readonly text: string };

export type McpProtectedNotification = {
  readonly values: ReadonlyArray<string>;
};

export type McpSetProtocolVersionNotification = { readonly version: string };

/** Every method's params, keyed by its wire name. */
export type MachineMethodParams = {
  readonly hello: HelloParams;
  readonly "paths.list": PathsListParams;
  readonly "fs.stat": FsStatParams;
  readonly "fs.list": FsListParams;
  readonly "fs.read": FsReadParams;
  readonly "fs.edit": FsMutateParams;
  readonly "fs.write": FsWriteParams;
  readonly "fs.bytes": FsBytesParams;
  readonly "fs.grep": FsGrepParams;
  readonly "mcp.servers": McpServersParams;
  readonly "mcp.open": McpOpenParams;
  readonly "git.inspect": GitInspectParams;
  readonly "git.worktreeAdd": GitWorktreeAddParams;
  readonly "git.worktreeList": GitWorktreeListParams;
  readonly "git.worktreeRemove": GitWorktreeRemoveParams;
  readonly "git.locate": GitLocateParams;
  readonly "git.state": GitStateParams;
};

/** Every method's result, keyed by the same names. */
export type MachineMethodResults = {
  readonly hello: HelloResult;
  readonly "paths.list": PathsListResult;
  readonly "fs.stat": FsStatResult;
  readonly "fs.list": FsListResult;
  readonly "fs.read": FsReadResult;
  readonly "fs.edit": FsMutateResult;
  readonly "fs.write": FsMutateResult;
  readonly "fs.bytes": FsBytesResult;
  readonly "fs.grep": FsGrepResult;
  readonly "mcp.servers": McpServersResult;
  readonly "mcp.open": McpOpenResult;
  readonly "git.inspect": GitInspectResult;
  readonly "git.worktreeAdd": GitWorktreeAddResult;
  readonly "git.worktreeList": GitWorktreeListResult;
  readonly "git.worktreeRemove": GitWorktreeRemoveResult;
  readonly "git.locate": GitLocateResult;
  readonly "git.state": GitStateResult;
};

export type MachineMethod = keyof MachineMethodParams;
