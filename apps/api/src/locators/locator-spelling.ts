import {
  invalidSelectorMessage,
  isSelectorSuffix,
  splitSelectorSuffix,
} from '@workspace/native-file-tools';

export type LocatorParseFailure = {
  readonly type: 'invalid_path' | 'invalid_selector';
  readonly message: string;
};

/**
 * What one locator grammar reports about a submitted value. Every consumer of
 * a scheme (permission projection, import labels, grep scopes) reads these
 * facts instead of parsing the scheme again, and keeps its own policy.
 */
export type ParsedLocator = {
  /** The canonical text a read is admitted under: no selector. `locatorIdentityOf` lower-cases its scheme. */
  readonly resource: string;
  /** The canonical text a mutation or a redirect hop is matched on: the suffix stays. Its scheme is lower-cased likewise. */
  readonly literal: string;
  /**
   * The submitted text with a valid read selector removed: as written where the
   * grammar keeps the spelling, canonical where it normalizes (Chat, Project).
   */
  readonly withoutSelector: string;
  /** The suffix the grammar splits off, as written; it may be outside the selector grammar. */
  readonly selector?: string;
  /** Where the colon that opens `selector` sits in the submitted text. */
  readonly selectorAt?: number;
  /** The logical prefix of the rest that grep never cuts at a glob (kb Space, skill name). */
  readonly authority?: string;
};

/**
 * One scheme's pure grammar. `parse` takes the whole submitted text and
 * returns `undefined` for a value of another scheme or one the grammar
 * refuses; every consumer then matches the text as written.
 */
export type LocatorIdentity = {
  /** The lower-case schemes this grammar owns. */
  readonly schemes: readonly [string, ...Array<string>];
  parse(value: string): ParsedLocator | undefined;
};

/** The text with its trailing read selector removed, when the shared grammar admits one. */
export function selectorFreeText(text: string): string {
  const { path, selector } = splitSelectorSuffix(text);

  return selector !== undefined && isSelectorSuffix(selector) ? path : text;
}

/** The selector fields of the shared suffix split, valid or not. */
export function suffixSelectorFields(
  value: string,
): Pick<ParsedLocator, 'selector' | 'selectorAt'> {
  const { path, selector } = splitSelectorSuffix(value);

  return selector === undefined ? {} : { selector, selectorAt: path.length };
}

/**
 * A locator whose grammar adds nothing to the shared suffix split: its
 * canonical text is the text as written, or `literal` when the grammar
 * rewrites it.
 */
export function suffixSplitLocator(
  value: string,
  literal: string = value,
): ParsedLocator {
  return {
    resource: selectorFreeText(literal),
    literal,
    withoutSelector: selectorFreeText(value),
    ...suffixSelectorFields(value),
  };
}

/** The part of `rest` up to the first separator: the logical authority grep never cuts at a glob. */
export function authorityOf(rest: string): string {
  const separator = rest.indexOf('/');

  return separator === -1 ? rest : rest.slice(0, separator + 1);
}

/**
 * A parsed `<scheme>://<authority>[/<path>][:selector]` locator. Its
 * selector-free texts cut at the first colon of the part after the scheme,
 * which is where the permission projection has always cut them.
 */
export function authorityLocator(
  value: string,
  rest: string,
  resource: string,
  selector: string | undefined,
): ParsedLocator {
  const authority = authorityOf(rest);

  if (selector === undefined)
    return { resource, literal: resource, withoutSelector: value, authority };
  const literal = `${resource}:${selector}`;

  return {
    resource: cutAtRestColon(literal),
    literal,
    withoutSelector: cutAtRestColon(value),
    selector,
    selectorAt: value.length - selector.length - 1,
    authority,
  };
}

/** The text before the first colon after its `scheme://`. */
function cutAtRestColon(text: string): string {
  const restStart = text.indexOf('://') + 3;

  return text.slice(0, restStart + text.slice(restStart).indexOf(':'));
}

/** A value its grammar refuses: matched as written, with the shared split's selector. */
export function refusedLocator(value: string): ParsedLocator {
  return {
    resource: value,
    literal: value,
    withoutSelector: value,
    ...suffixSelectorFields(value),
  };
}

/**
 * The one canonical encoding of a decoded relative path: each segment encoded,
 * the separators left as separators. A canonical resource identity and the
 * spelling a selector refusal names both encode exactly once this way.
 */
export function encodeRelativePath(relativePath: string): string {
  return relativePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Decode each path segment exactly once, rejecting encoded separators and
 * strings that cannot be passed through URI encoding safely.
 */
export function decodeRelativePath(path: string): string | undefined {
  try {
    const segments = path
      .split('/')
      .map((segment) => decodeURIComponent(segment));

    // Check before joining: validation cannot distinguish an introduced slash
    // or an unpaired surrogate after the segments have been combined.
    if (
      segments.some(
        (segment) => segment.includes('/') || hasUnpairedSurrogate(segment),
      )
    ) {
      return undefined;
    }

    return segments.join('/');
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

function hasUnpairedSurrogate(value: string): boolean {
  const withoutPairs = value.replaceAll(/[\uD800-\uDBFF][\uDC00-\uDFFF]/gu, '');

  return /[\uD800-\uDFFF]/u.test(withoutPairs);
}

/**
 * The split-off suffix as a model resubmits it with its colon made literal.
 * The resubmitted locator is percent-decoded like any other, so a valid `%HH`
 * escape is kept and names the same character. A stray `%`, and an ASCII
 * escape that decodes to a separator or a control character, is encoded as
 * `%25`; a multi-byte escape is kept as written.
 */
export function encodeSelectorSuffix(selector: string): string {
  return selector
    .replaceAll(
      /%(?![\dA-Fa-f]{2})|%(?=2[Ff]|5[Cc]|[01][\dA-Fa-f]|7[Ff])/gu,
      '%25',
    )
    .replaceAll(':', '%3A');
}

/**
 * The one refusal for a suffix outside the grammar: the shared sentence names
 * the working forms, and a locator that has an encoded spelling for a literal
 * colon follows them with that spelling. A source with no resource path to
 * name — the Space directory, a package root, the catalog — passes nothing and
 * gets the forms alone.
 */
export function selectorRefusalMessage(spelling: string | undefined): string {
  return invalidSelectorMessage(
    spelling === undefined
      ? undefined
      : `For a literal colon, write this locator as ${spelling}`,
  );
}
