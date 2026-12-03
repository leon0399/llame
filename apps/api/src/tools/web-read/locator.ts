import {
  parsePathScheme,
  canonicalSelector,
  formatLineRange,
  isSelectorSuffix,
  LINE_COLUMN_SUFFIX,
  OUTLINE_SUFFIX,
  RAW_SUFFIX,
} from '@workspace/native-file-tools';

import {
  encodeSelectorSuffix,
  type LocatorIdentity,
  selectorRefusalMessage,
  type LocatorParseFailure,
} from '../../locators/locator-spelling';

/**
 * A web locator the tool will request: the canonical URL text with the
 * trailing selector split off, so `url` is exactly what leaves the process
 * and exactly what policy matches.
 */
export type WebLocator = {
  readonly url: string;
  readonly selector?: string;
  /** The fragment when it is exactly a GitHub line anchor, as written. The
   *  read applies it only to a render whose adapter claims the source's
   *  lines; every other render drops it, as the request drops a fragment, so
   *  keeping it here changes no request and no permission text, which both
   *  use `url`. */
  readonly lineAnchor?: string;
};

/** `L10`, `L10-L20`, and either with a `C<c>` column after a line number. */
const LINE_ANCHOR = /^L(\d+)(?:C\d+)?(?:-L(\d+)(?:C\d+)?)?$/u;

const INVALID_URL_MESSAGE =
  'Write this locator as an absolute http:// or https:// URL.';

/** Names no part of the locator: a credential must never reach the model. */
const CREDENTIALS_MESSAGE =
  'A web locator must not carry credentials; remove the userinfo before the host.';

/** A locator split from its trailing selector, before either is validated. */
type SplitLocator = { readonly url: string; readonly selector?: string };

/**
 * Whether the colon at `index` may begin a selector, which only ever trails
 * the last segment of a path. A locator with no path at all cannot hold one:
 * the only colon after its scheme opens the port, so `https://example.test:88`
 * is port 88 and `https://example.test/:88` is line 88 of the site root. A
 * locator that carries a query or a fragment cannot hold one either: every
 * colon the query or the fragment opened — `?time=10:30:00`, `#x:raw`, or
 * `?b/c:10-20`, whose last slash sits inside the query — is URL text, and
 * splitting at one would request a URL the model never wrote and silently
 * drop the rest of its own locator.
 */
function opensSelector(text: string, index: number): boolean {
  const authority = text.indexOf('//') + 2;
  const lastSlash = text.lastIndexOf('/');

  if (lastSlash < authority) return false;

  if (index <= lastSlash) return false;

  return !/[?#]/u.test(text);
}

/**
 * The split {@link parseWebLocator} makes, exposed so permission matching
 * strips exactly what the read tool splits off and nothing else.
 *
 * The shared patterns are tried in the splitter's own order: the `:raw` forms
 * first, then the `:outline` forms, then the line-and-column form, else the
 * last colon after the last slash. A URL's own scheme colon can never win,
 * because it always precedes the authority's slashes; whether a match may
 * split at all is `opensSelector`'s call. A trailing `:raw` claims the colon
 * segment before it as the range list when that segment has the member-list
 * shape and keeps the suffix as written, so `guide:60-64:raw` is `60-64:raw`
 * downstream while `notes:draft:raw` stays the raw read of `notes:draft`.
 *
 * A `:N:M` tail is claimed whole by the representation patterns, so
 * `x.ts:raw:12:5` is the refused shape `raw:12:5` rather than line 12 of
 * `x.ts:raw`, and the standalone `N:M` form is claimed before the last-colon
 * fallback, so `x.ts:12:5` is line 12 of `x.ts`.
 */
export function splitWebSelector(text: string): SplitLocator {
  const raw = RAW_SUFFIX.exec(text);

  if (raw !== null && opensSelector(text, raw.index)) {
    const before = text.slice(0, raw.index);

    if (raw[1] !== undefined) {
      // The group is the whole representation operand: a range list, or a
      // `:N:M` tail the grammar refuses later, never a colon left behind for
      // the fallback to read as the line.
      return { url: before, selector: `raw:${raw[1]}` };
    }

    // The colon before the list may open a selector on its own terms: the
    // `opensSelector` gate is what keeps a port, a query, and a fragment out
    // of the claim, exactly as it does for every other split here.
    const colon = before.lastIndexOf(':');

    if (opensSelector(text, colon)) {
      // The claim is the grammar's own `<list>:raw` spelling, so the segment
      // behind a trailing `:raw` is the range list exactly when the shared
      // grammar admits that suffix. A segment that merely ends in digits keeps
      // its colon and stays the raw read of that path. The suffix is the text
      // the model wrote, so it names the same selector the path splitter does.
      const list = before.slice(colon + 1);

      if (isSelectorSuffix(`${list}:raw`)) {
        return { url: before.slice(0, colon), selector: `${list}:raw` };
      }
    }

    return { url: before, selector: 'raw' };
  }

  const outline = OUTLINE_SUFFIX.exec(text);

  if (outline !== null && opensSelector(text, outline.index)) {
    return {
      url: text.slice(0, outline.index),
      selector: text.slice(outline.index + 1),
    };
  }

  // A compiler-style `:N:M` names line `N`: the pair is one selector form, so
  // it is claimed before the last-colon fallback would read only the column.
  const lineColumn = LINE_COLUMN_SUFFIX.exec(text);

  if (lineColumn !== null && opensSelector(text, lineColumn.index)) {
    return {
      url: text.slice(0, lineColumn.index),
      selector: text.slice(lineColumn.index + 1),
    };
  }

  const colon = text.lastIndexOf(':');

  if (!opensSelector(text, colon)) return { url: text };

  return { url: text.slice(0, colon), selector: text.slice(colon + 1) };
}

/**
 * Admit one URL text: parsable, web scheme, no credentials. The caller has
 * already cut any fragment off, so only an admitted, fragment-free text
 * reaches a message that names it or a request that uses it.
 */
function parseWebUrl(
  text: string,
): { readonly href: string } | LocatorParseFailure {
  let url: URL;

  try {
    url = new URL(text);
  } catch {
    return { type: 'invalid_path', message: INVALID_URL_MESSAGE };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { type: 'invalid_path', message: INVALID_URL_MESSAGE };
  }

  if (url.username !== '' || url.password !== '') {
    return { type: 'invalid_path', message: CREDENTIALS_MESSAGE };
  }

  return { href: canonicalHref(url) };
}

function normalizePercentEscapes(value: string): string {
  return value.replaceAll(
    /%([0-9a-f]{2})|%/giu,
    (_escape: string, hex: string | undefined) => {
      if (hex === undefined) return '%25';
      const byte = Number.parseInt(hex, 16);

      const unreserved =
        (byte >= 0x41 && byte <= 0x5a) ||
        (byte >= 0x61 && byte <= 0x7a) ||
        (byte >= 0x30 && byte <= 0x39) ||
        byte === 0x2d ||
        byte === 0x2e ||
        byte === 0x5f ||
        byte === 0x7e;

      return unreserved ? String.fromCharCode(byte) : `%${hex.toUpperCase()}`;
    },
  );
}

/**
 * The URL serialization with its host's root dot dropped and path and query
 * escapes normalized to a fixed point. It decodes only unreserved escapes,
 * uppercases other valid escapes, and encodes a stray `%` before it can expose
 * a new escape. Otherwise `/%%370rivate` would become `/%70rivate`, which a
 * server decodes as `/private`; repeated decoding would also change `%2570`.
 * Assigning the normalized path back through the URL parser applies its
 * dot-segment handling, so policy and the request use the same text.
 */
export function canonicalHref(url: URL): string {
  if (url.hostname.endsWith('.')) {
    url.hostname = url.hostname.slice(0, -1);
  }

  url.pathname = normalizePercentEscapes(url.pathname);

  if (url.search !== '') {
    url.search = normalizePercentEscapes(url.search);
  }

  return url.href;
}

/**
 * The locator without the fragment the request would drop anyway. A page's
 * anchor is ordinary text in the links a model reads, so refusing it cost a
 * call and taught nothing; cutting it here keeps one text for the policy
 * decision, the message, and the request. A bare `#` is a fragment too.
 */
export function stripFragment(text: string): string {
  const delimiter = text.indexOf('#');

  return delimiter === -1 ? text : text.slice(0, delimiter);
}

/**
 * The selector a GitHub line anchor names, with its columns dropped:
 * `L10C5-L20C3` selects lines 10 through 20 like `L10-L20`, and `L10` keeps
 * line 10. Only an anchor the parser admitted reaches here, so a text it
 * does not match yields no selector rather than a second refusal.
 */
export function anchorSelector(anchor: string): string | undefined {
  const match = LINE_ANCHOR.exec(anchor);

  if (match === null) return undefined;

  return match[2] === undefined
    ? `L${match[1]}`
    : formatLineRange(Number(match[1]), Number(match[2]));
}

/**
 * The spelling the model resubmits for a suffix that meant a literal colon.
 * Every colon of the last path segment is encoded, not only the one the split
 * took: a hint that leaves an earlier one behind splits again on the next
 * attempt, so the model pays another cycle per colon. The segment's own
 * escapes are already canonical and are left alone; the suffix is encoded
 * whole. The scheme, host, and port colons precede the last slash and stay as
 * the model wrote them.
 */
function literalColonSpelling(href: string, selector: string): string {
  const lastSlash = href.lastIndexOf('/');
  const segment = href.slice(lastSlash + 1).replaceAll(':', '%3A');

  return `${href.slice(0, lastSlash + 1)}${segment}%3A${encodeSelectorSuffix(selector)}`;
}

/**
 * The hint for a locator the URL parser rejected outright. Two of those are
 * worth naming rather than answering with "write an absolute URL", which
 * tells a model that wrote a nearly correct locator nothing: a selector
 * written straight after the authority (`https://example.test:1-5`) sits
 * where the port belongs, and a port that is not a number
 * (`https://example.test:abc/`) is the only broken part of an otherwise
 * absolute URL. The first answer names the serialization with the selector in
 * its canonical spelling (`https://example.test/:L1-5`).
 */
function unparsableLocator(text: string): LocatorParseFailure {
  const generic: LocatorParseFailure = {
    type: 'invalid_path',
    message: INVALID_URL_MESSAGE,
  };

  const colon = text.lastIndexOf(':');

  if (colon <= text.indexOf('//') + 1) return generic;
  const suffix = text.slice(colon + 1);
  const target = parseWebUrl(text.slice(0, colon));

  if ('type' in target) return generic;

  // Only a selector the grammar reads is worth naming as the locator that
  // works: the suffix sits where the port belongs, and a reserved or
  // misplaced shape is refused downstream, so it gets the port answer.
  const canonical = canonicalSelector(suffix);

  if (canonical !== undefined) {
    return {
      type: 'invalid_path',
      message: `Write this locator as ${target.href}:${canonical}`,
    };
  }

  // What follows the colon is where the port belongs, so say so and name the
  // same locator without one rather than inventing a number.
  const slash = suffix.indexOf('/');
  const port = slash === -1 ? suffix : suffix.slice(0, slash);

  if (!/^\d*$/u.test(port)) {
    return {
      type: 'invalid_path',
      message: `A port must be a number: write this locator with one, or as ${target.href}`,
    };
  }

  return generic;
}

/**
 * Parse one submitted locator into the URL the request will use. Anything the
 * WHATWG parser can normalize — an uppercase scheme or host, an explicit
 * default port, a host's root dot, an encoded or Unicode host, unencoded path
 * and query characters, a fragment the request drops — is normalized rather
 * than refused, because refusing it cost a call and taught a model nothing it
 * could carry to the next locator. What is refused is what no normalization
 * can fix: a text that is not a URL, a scheme that is not `http`/`https`, a
 * suffix outside the selector grammar, and userinfo, which the tool must
 * never send. Permission matching sees both texts, so a spelling cannot be
 * arranged to miss a reject clause.
 *
 * A colon opens a selector only after the path separator, so
 * `https://example.test:88` is port 88 while `https://example.test/:88` is
 * line 88.
 */
export function parseWebLocator(
  submitted: string,
): WebLocator | LocatorParseFailure {
  const text = stripFragment(submitted);
  // Admitted whole before the split: a userinfo the split would cut through
  // (`https://user:secret@host`) is refused here, so no later message can
  // name a credential.
  const admitted = parseWebUrl(text);

  if ('type' in admitted) {
    return admitted.message === INVALID_URL_MESSAGE
      ? unparsableLocator(text)
      : admitted;
  }

  const { url, selector } = splitWebSelector(text);
  // The URL half is parsed in its own right, because that is the text the
  // request and the permission decision use.
  const target = parseWebUrl(url);

  if ('type' in target) return target;

  // The one refusal for a suffix outside the grammar, whatever the model was
  // reaching for: the shared sentence names the working forms every source
  // accepts, and this source's own sentence then names the spelling of the same
  // locator with its colons literal.
  if (selector !== undefined && !isSelectorSuffix(selector)) {
    return {
      type: 'invalid_selector',
      message: selectorRefusalMessage(
        literalColonSpelling(target.href, selector),
      ),
    };
  }

  const fragment = submitted.slice(text.length + 1);
  const lineAnchor = LINE_ANCHOR.test(fragment) ? fragment : undefined;

  return {
    url: target.href,
    ...(selector !== undefined && { selector }),
    ...(lineAnchor !== undefined && { lineAnchor }),
  };
}

/**
 * The `http://` and `https://` grammar as a locator identity. A valid read's
 * resource is exactly the URL the request sends: a second split of its
 * canonical text could read a decoded colon as a selector. A locator the URL
 * parser refuses keeps the text as written, minus its valid selector.
 */
export const WEB_LOCATOR_IDENTITY: LocatorIdentity = {
  schemes: ['http', 'https'],
  parse(value) {
    const scheme = parsePathScheme(value)?.scheme;

    if (scheme !== 'http' && scheme !== 'https') return undefined;
    const fragmentFree = stripFragment(value);
    const split = splitWebSelector(fragmentFree);
    const parsed = parseWebLocator(value);

    const withoutSelector =
      split.selector !== undefined && isSelectorSuffix(split.selector)
        ? `${split.url}${value.slice(fragmentFree.length)}`
        : value;

    const selectorFields =
      split.selector === undefined
        ? {}
        : { selector: split.selector, selectorAt: split.url.length };

    if ('type' in parsed)
      return {
        resource: withoutSelector,
        literal: value,
        withoutSelector,
        ...selectorFields,
      };

    return {
      resource: parsed.url,
      // The selector trails the URL exactly as written, so a fragment the
      // request drops cannot smuggle clause-matching text past an allow.
      literal:
        split.selector === undefined
          ? parsed.url
          : `${parsed.url}${fragmentFree.slice(split.url.length)}`,
      withoutSelector,
      ...selectorFields,
    };
  },
};
