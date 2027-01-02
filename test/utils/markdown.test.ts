import { describe, it, expect } from 'vitest';
import { codeSpan, tableCell } from '../../src/utils/markdown.js';
import { readCodeSpans, readTableRow } from './read-code-spans.js';

describe('codeSpan', () => {
  it.each([
    ['a symbol', 'Pets.getKind', '`Pets.getKind`'],
    ['a string literal type', '"dog"', '`"dog"`'],
    ['a generic type', 'Promise<"dog">', '`Promise<"dog">`'],
    ['a union type', '"cat" | "dog"', '`"cat" | "dog"`'],
    ['a number', 5, '`5`'],
    ['a wildcard', 'Pets.*', '`Pets.*`'],
    ['a backslash', 'Acme\\Pets', '`Acme\\Pets`'],
  ])('writes %s between two backticks', (_, value, expected) => {
    expect(codeSpan(value)).toBe(expected);
  });

  it.each([
    ['a template literal type', '`${string}-dog`', '`` `${string}-dog` ``'],
    ['a backtick in the middle', 'Lowercase<`a-${string}`>', '``Lowercase<`a-${string}`>``'],
    ['one backtick', '`', '`` ` ``'],
    ['a run of two backticks', 'a``b', '```a``b```'],
    ['runs of one and three backticks', '`a```b', '```` `a```b ````'],
    ['a backtick at the start only', '`a', '`` `a ``'],
    ['a backtick at the end only', 'a`', '`` a` ``'],
  ])('gives %s a fence that is longer than each run of backticks', (_, value, expected) => {
    expect(codeSpan(value)).toBe(expected);
  });

  it.each([
    ['a space at each end', ' a ', '`  a  `'],
    ['a space at the start only', ' a', '` a`'],
    ['a space at the end only', 'a ', '`a `'],
    ['one space', ' ', '` `'],
    ['spaces only', '   ', '`   `'],
    ['a space at each end of a tab', ' \t ', '`  \t  `'],
    ['a backtick and a space', '` ', '`` `  ``'],
  ])('keeps the spaces of %s', (_, value, expected) => {
    expect(codeSpan(value)).toBe(expected);
  });

  it.each([
    ['a line feed', '{\n  id: string;\n}', '`{   id: string; }`'],
    ['a carriage return and a line feed', 'a\r\nb', '`a b`'],
    ['a carriage return', 'a\rb', '`a b`'],
    ['a line feed at each end', '\na\n', '`  a  `'],
  ])('writes %s as one space', (_, value, expected) => {
    expect(codeSpan(value)).toBe(expected);
  });

  it('writes an empty value as text, because a code span cannot be empty', () => {
    expect(codeSpan('')).toBe('(empty)');
    expect(readCodeSpans(`from ${codeSpan('')} to ${codeSpan('a')}`)).toEqual(['a']);
  });

  // A renderer gives back each value, also when another span follows it.
  it.each([
    'Pets.getKind',
    '"dog"',
    'Promise<"dog">',
    '`${string}-dog`',
    'Lowercase<`a-${string}`>',
    '`',
    '``',
    'a``b',
    '`a```b',
    '`a',
    'a`',
    ' a ',
    ' a',
    'a ',
    ' ',
    '   ',
    ' \t ',
    '` ',
    ' `',
    '\\',
    'a\\',
    '\\`',
    '*bold* _em_ [link](x) <b> &amp; # > -',
    'a | b',
    'a\\|b',
  ])('a renderer reads %j back', (value) => {
    expect(readCodeSpans(codeSpan(value))).toEqual([value]);
    expect(
      readCodeSpans(`Type changed for ${codeSpan('Pet.kind')} from ${codeSpan(value)} to ${codeSpan(value)}.`),
    ).toEqual(['Pet.kind', value, value]);
  });

  it('a renderer reads a value with line endings back with spaces', () => {
    expect(readCodeSpans(codeSpan('\na\r\nb\rc\n'))).toEqual([' a b c ']);
  });
});

describe('tableCell', () => {
  it('leaves text with no pipe and no line ending as it is', () => {
    expect(tableCell('Symbol `Pet` was removed')).toBe('Symbol `Pet` was removed');
  });

  it('puts a backslash before each pipe, also inside a code span', () => {
    expect(tableCell('a | b')).toBe('a \\| b');
    expect(tableCell('from `"cat" | "dog"` to `PetKind | undefined`')).toBe(
      'from `"cat" \\| "dog"` to `PetKind \\| undefined`',
    );
  });

  it('puts one more backslash before a pipe that has a backslash', () => {
    expect(tableCell('`a\\|b`')).toBe('`a\\\\|b`');
  });

  it.each([
    ['a line feed', 'a\nb'],
    ['a carriage return and a line feed', 'a\r\nb'],
    ['a carriage return', 'a\rb'],
  ])('writes %s as one space', (_, text) => {
    expect(tableCell(text)).toBe('a b');
  });

  // GitHub splits a row at each `|` that has no backslash, and then reads
  // the code spans of each cell.
  it.each([
    'Pets.getKind',
    '"cat" | "dog"',
    '`${string}-dog` | undefined',
    'a\\|b',
    '|',
    '||',
    '| a |',
    '{\n  kind: "cat" | "dog";\n}',
  ])('GitHub reads %j back from a cell', (value) => {
    const row = `| ${tableCell(codeSpan('field_type_changed'))} | ${tableCell(`Type changed from ${codeSpan(value)} to ${codeSpan('PetKind')}`)} |`;
    expect(row).not.toMatch(/[\r\n]/);
    const cells = readTableRow(row);
    expect(cells).toHaveLength(2);
    expect(readCodeSpans(cells[0])).toEqual(['field_type_changed']);
    expect(readCodeSpans(cells[1])).toEqual([value.replace(/\r\n|\r|\n/g, ' '), 'PetKind']);
  });
});
