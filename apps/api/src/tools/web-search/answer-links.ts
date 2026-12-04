/**
 * A Markdown inline link: its text and the destination it points at, in either
 * CommonMark form. A bare destination can hold balanced parentheses one level
 * deep (`/wiki/Foo_(bar)`) and an escaped character; a pointy destination is
 * wrapped in `<` and `>`. An optional title follows after whitespace, delimited
 * by `"`, `'`, or `(`. Each repeated alternative starts with a different
 * character, so a hostile line cannot make the engine backtrack.
 */
export const MARKDOWN_LINK =
  /\[([^[\]\n]*)\]\([ \t\n]*(?:<([^<>\n]*)>|((?:[^()\s\\]|\\[!-/:-@[-`{-~]|\([^()\s]*\))*))(?:[ \t\n]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t\n]*\)/gu;

/**
 * A URL written as itself rather than as a Markdown link target, with balanced
 * parentheses one level deep. The last character cannot be sentence
 * punctuation or Markdown emphasis, so deleting a copy keeps the text around it
 * intact.
 */
export const BARE_URL =
  /\bhttps?:\/\/(?:[^\s<>()[\]"'`]|\([^\s<>()[\]"'`]*\))*(?:[^\s<>()[\]"'`.,;:!?*_]|\([^\s<>()[\]"'`]*\))/giu;

/** One span of answer text that a cut must not split: a link or a bare URL. */
export type AnswerLinkRange = { readonly start: number; readonly end: number };

/**
 * The Markdown links and bare URLs of answer text, as source offsets, so a
 * bounded or trimmed answer never ends inside a link target.
 */
export function answerLinkRanges(text: string): Array<AnswerLinkRange> {
  return [MARKDOWN_LINK, BARE_URL].flatMap((pattern) =>
    [...text.matchAll(pattern)].map((match) => {
      const start = match.index ?? 0;

      return { start, end: start + match[0].length };
    }),
  );
}
