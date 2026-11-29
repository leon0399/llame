import type { RequestEnvelope } from "./types";

export type PathsListParams = { readonly envelope: RequestEnvelope };

/** One registered address: a directory root, or one exact file path. */
export type PathEntry = {
  /** Absolute. */
  readonly path: string;
  /** True when the entry admits its directory and every path below it. */
  readonly recursive: boolean;
};

export type PathsListResult = {
  /** Every registered address, in configuration order. */
  readonly paths: ReadonlyArray<PathEntry>;
  /** `LLAME.md` beside the daemon's `config.toml`, or null when unreported. */
  readonly instructionFile: string | null;
};
