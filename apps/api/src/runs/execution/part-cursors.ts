/**
 * The ids the live event stream names the open text and reasoning parts by.
 * One instance per attempt: the text epoch counts across the attempt's calls,
 * so a part id never repeats within one.
 *
 * A wire may keep one text id for a whole step (Chat Completions sends `0`
 * across a tool call), while a tool-call part always ends the text part (D3).
 * Text the wire streams after a call then gets an id of its own, so the part
 * it opens starts at its own sequence and a failed send's cut can name it in
 * the live view too.
 */
export class PartCursors {
  #textPartId: string | undefined;
  /** The id the wire itself carries for the open text part (undefined = none). */
  #wireTextPartId: string | undefined;
  /**
   * Whether a complete tool-call part ended the text part since its last
   * delivery: the next text starts a new part even under the same wire id.
   */
  #textPartEnded = false;
  #textPartEpoch = 0;
  #reasoningPartId: string | undefined;

  get textPartId(): string | undefined {
    return this.#textPartId;
  }

  get reasoningPartId(): string | undefined {
    return this.#reasoningPartId;
  }

  /** Whether text delivered under `wirePartId` opens a new text part. */
  startsTextPart(wirePartId: string | undefined): boolean {
    return wirePartId !== this.#wireTextPartId || this.#textPartEnded;
  }

  adoptTextPart(wirePartId: string | undefined): void {
    const changed = wirePartId !== this.#wireTextPartId;
    this.#wireTextPartId = wirePartId;
    this.#textPartEnded = false;
    this.#textPartId =
      changed || wirePartId === undefined
        ? wirePartId
        : `${wirePartId}#${(this.#textPartEpoch += 1)}`;
  }

  /** A complete tool-call part ended the open text part. */
  endTextPart(): void {
    this.#textPartEnded = true;
  }

  /** Reasoning intervened: the next text delta opens a new part. */
  clearTextPart(): void {
    this.#textPartId = undefined;
    this.#wireTextPartId = undefined;
  }

  /** Whether reasoning delivered under `partId` opens a new reasoning part. */
  startsReasoningPart(partId: string | undefined): boolean {
    return partId !== this.#reasoningPartId;
  }

  adoptReasoningPart(partId: string | undefined): void {
    this.#reasoningPartId = partId;
  }

  /** Text intervened: the next reasoning delta opens a new part. */
  clearReasoningPart(): void {
    this.#reasoningPartId = undefined;
  }

  /** A discarded send leaves no open part. */
  reset(): void {
    this.#reasoningPartId = undefined;
    this.#textPartId = undefined;
    this.#wireTextPartId = undefined;
  }
}
