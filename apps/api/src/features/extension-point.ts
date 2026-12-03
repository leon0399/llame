/** What install needs from a point, whatever its contribution type. */
export interface PointLifecycle {
  readonly id: string;
  validate(): void;
  freeze(): void;
  discard(): void;
}

export interface Contribution {
  readonly point: PointLifecycle;
  stage(): void;
}

interface ExtensionPointOptions<T> {
  /** Checks everything contributed to the point; throws to reject the install. */
  readonly validate?: (contributions: ReadonlyArray<T>) => void;
}

const definedPoints = new Map<string, PointLifecycle>();

/**
 * A place where features add values of one type. The owner of the thing being
 * extended defines the point and its type; this module never knows either.
 * The members are for `installFeatures` and `contributionsTo`, not for owners.
 */
export class ExtensionPoint<T> implements PointLifecycle {
  readonly id: string;
  readonly #validate: ((contributions: ReadonlyArray<T>) => void) | undefined;
  #staged: Array<T> = [];
  #frozen: ReadonlyArray<T> | undefined;

  constructor(id: string, options: ExtensionPointOptions<T>) {
    this.id = id;
    this.#validate = options.validate;
  }

  stage(value: T): void {
    this.#staged.push(value);
  }

  validate(): void {
    this.#validate?.(this.#staged);
  }

  /** What is staged so far, for a validator that checks its own contributions
   * against another point's. Every point is staged before any validates. */
  staged(): ReadonlyArray<T> {
    return this.#staged;
  }

  freeze(): void {
    this.#frozen = Object.freeze([...this.#staged]);
  }

  discard(): void {
    this.#staged = [];
  }

  read(): ReadonlyArray<T> {
    if (this.#frozen === undefined) {
      throw new Error(
        `Features are not installed: call installFeatures at the process entry before reading extension point "${this.id}".`,
      );
    }

    return this.#frozen;
  }
}

export function defineExtensionPoint<T>(
  id: string,
  options: ExtensionPointOptions<T> = {},
): ExtensionPoint<T> {
  if (definedPoints.has(id)) {
    throw new Error(`Extension point "${id}" is already defined.`);
  }

  const point = new ExtensionPoint<T>(id, options);

  definedPoints.set(id, point);

  return point;
}

export function contribute<T>(
  point: ExtensionPoint<T>,
  value: T,
): Contribution {
  return { point, stage: () => point.stage(value) };
}

export function allDefinedPoints(): ReadonlyArray<PointLifecycle> {
  return [...definedPoints.values()];
}
