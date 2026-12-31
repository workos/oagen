/**
 * A reader for the code spans of one Markdown paragraph, by the rules of
 * CommonMark (section "Code spans"). The tests read a message with it, as a
 * renderer does, and compare the result with the values the message shows.
 */

const LINE_ENDING = /\r\n|\r|\n/g;

/** The index after the run of backticks that starts at `from`. */
function endOfRun(markdown: string, from: number): number {
  let index = from;
  while (markdown[index] === '`') index++;
  return index;
}

/** The start of the next run of `length` backticks at or after `from`, or -1. */
function closingRun(markdown: string, from: number, length: number): number {
  let index = from;
  while (index < markdown.length) {
    if (markdown[index] !== '`') {
      index++;
      continue;
    }
    const end = endOfRun(markdown, index);
    if (end - index === length) return index;
    index = end;
  }
  return -1;
}

/**
 * The code spans of `markdown` in order, and the text that is in no span.
 *
 * A span starts at a run of backticks and ends at the next run of the same
 * length. A run with no such partner is text. Each line ending of the content
 * becomes a space. Content that starts and ends with a space, and holds
 * another character, loses one space at each end.
 */
function read(markdown: string): { spans: string[]; text: string } {
  const spans: string[] = [];
  let text = '';
  let index = 0;
  while (index < markdown.length) {
    if (markdown[index] !== '`') {
      text += markdown[index];
      index++;
      continue;
    }
    const contentStart = endOfRun(markdown, index);
    const fence = contentStart - index;
    const contentEnd = closingRun(markdown, contentStart, fence);
    if (contentEnd === -1) {
      text += markdown.slice(index, contentStart);
      index = contentStart;
      continue;
    }
    const content = markdown.slice(contentStart, contentEnd).replace(LINE_ENDING, ' ');
    const stripped = content.startsWith(' ') && content.endsWith(' ') && /[^ ]/.test(content);
    spans.push(stripped ? content.slice(1, -1) : content);
    index = contentEnd + fence;
  }
  return { spans, text };
}

/** The content of each code span of `markdown`, in order. */
export function readCodeSpans(markdown: string): string[] {
  return read(markdown).spans;
}

/** The text of `markdown` that is in no code span. A backtick here is one that opens no span. */
export function textOutsideCodeSpans(markdown: string): string {
  return read(markdown).text;
}

/**
 * The cells of one row of a Markdown table, as GitHub reads the row: a `|`
 * with no backslash before it ends a cell, and `\|` is a `|` of the content.
 * The result has the text of each cell, with no space at its two ends.
 */
export function readTableRow(row: string): string[] {
  const cells: string[] = [];
  let cell = '';
  for (let index = 0; index < row.length; index++) {
    const char = row[index];
    if (char === '\\' && row[index + 1] === '|') {
      cell += '|';
      index++;
    } else if (char === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += char;
    }
  }
  // The text before the first `|` and after the last one is not a cell.
  return cells.slice(1);
}
