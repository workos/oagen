/**
 * Markdown text for the messages that a command prints.
 *
 * A message goes to a terminal and, through `compat-summary`, into a Markdown
 * table. One function writes each symbol, parameter, type and value of a
 * message, so the two readers get the same text.
 */

/** The text for an empty value: a code span cannot be empty. */
const EMPTY_VALUE = '(empty)';

/** A line ending of CommonMark: a line feed, a carriage return, or the two together. */
const LINE_ENDING = /\r\n|\r|\n/g;

/** The length of the longest run of backticks in `text`. */
function longestBacktickRun(text: string): number {
  let longest = 0;
  let run = 0;
  for (const char of text) {
    run = char === '`' ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
}

/**
 * Write `value` as a Markdown code span (CommonMark, section "Code spans").
 *
 * In a terminal, the backticks read as quotes. In Markdown, the text between
 * them is literal: the quotes of `"dog"` stay apart from the quotes of a
 * message, and `Promise<Pet>` is not an HTML tag.
 *
 * The rules of a code span give the text:
 *
 * - The fence is one backtick longer than the longest run of backticks in the
 *   value, so no run in the value closes the span. `` `${string}-dog` `` gets
 *   a fence of two backticks.
 * - A line ending becomes one space, as a renderer shows it. The span stays
 *   on one line.
 * - A renderer removes one space from each end of a span that starts and ends
 *   with a space, unless the span holds spaces only. A value that starts or
 *   ends with a backtick gets that pair of spaces, which keeps its backtick
 *   apart from the fence. A value that starts and ends with a space gets the
 *   pair too, which keeps its own spaces.
 * - An empty value has no code span. Its text is `(empty)`.
 *
 * The result is correct in a paragraph. For a table, give the text of the
 * full cell to `tableCell`.
 */
export function codeSpan(value: string | number): string {
  const text = String(value).replace(LINE_ENDING, ' ');
  if (text === '') return EMPTY_VALUE;
  const fence = '`'.repeat(longestBacktickRun(text) + 1);
  const touchesFence = text.startsWith('`') || text.endsWith('`');
  const losesSpaces = text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text);
  const pad = touchesFence || losesSpaces ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * Write `text` as the content of one cell of a Markdown table (GitHub
 * Flavored Markdown, section "Tables").
 *
 * A `|` ends a cell, also inside a code span, so each `|` gets a backslash.
 * The table removes that backslash before it reads the code span, and the
 * span shows the `|` alone. A line ending ends the row, so each line ending
 * becomes one space.
 */
export function tableCell(text: string): string {
  return text.replace(LINE_ENDING, ' ').replace(/\|/g, '\\|');
}
