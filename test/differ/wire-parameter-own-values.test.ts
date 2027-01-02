import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parameterVerdict } from '../../src/differ/wire-content.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Schema = Record<string, unknown>;
const doc: Schema = { openapi: '3.1.0' };
const boolean = { type: 'boolean' };
const words = { type: 'string', enum: ['false', 'true'] };
const integer = { type: 'integer' };
const string = { type: 'string' };
const flags = { type: ['boolean', 'integer'] };
const open = { type: ['string', 'integer'] };
const ones = { type: 'integer', enum: [1, 2] };
const digits = { type: 'string', enum: ['1', '2'] };
const flag = { const: true };
const odd = { not: { multipleOf: 2 } };
// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's then keyword holds a schema.
const when = (test: unknown, rule: unknown): Schema => ({ if: test, then: rule });
const conditional = when(flag, false);

const value = (schema: unknown) => schema;
const list = (items: unknown): Schema => ({ type: 'array', items });
const fields = (tame: unknown): Schema => ({ type: 'object', properties: { tame } });
const map = (values: unknown): Schema => ({ type: 'object', additionalProperties: values });
// The parameter value and each position one level down have a text.
const levels: [string, (schema: unknown) => unknown][] = [
  ['the parameter value', value],
  ['items', list],
  ['a property value', fields],
  ['a map value', map],
];

const noChange = [undefined, undefined];
const breaking = ['breaking', 'breaking'];
const wider = ['additive', 'breaking'];
const narrower = ['breaking', 'additive'];

/** Give the verdict of a request parameter in the two directions. */
function verdicts(parameter: Schema, before: unknown, after: unknown, oldDoc = doc, newDoc = doc) {
  const [a, b] = [before, after].map((schema) => ({ ...parameter, schema }));
  return [parameterVerdict(oldDoc, a, newDoc, b, 'request'), parameterVerdict(newDoc, b, oldDoc, a, 'request')];
}

/** Give the verdict of a value that the API sends, in the two directions. */
const sent = (before: unknown, after: unknown, version = doc) =>
  (['response', 'payload'] as const).flatMap((side) => [
    parameterVerdict(version, { schema: before }, version, { schema: after }, side),
    parameterVerdict(version, { schema: after }, version, { schema: before }, side),
  ]);

const content = (schema: unknown) => ({ in: 'query', content: { 'application/json': { schema } } });

// Each of these styles gives the empty text to a null parameter value.
const parameters: [string, Schema][] = [
  ['query', { in: 'query' }],
  ['required query', { in: 'query', required: true }],
  ['header', { in: 'header' }],
  ['cookie', { in: 'cookie' }],
  ['path', { in: 'path', required: true }],
  ['path (label)', { in: 'path', required: true, style: 'label' }],
  ['path (matrix)', { in: 'path', required: true, style: 'matrix' }],
];

describe('a type list with boolean in a parameter value (#1064)', () => {
  it.each(parameters)('reads the list of a %s parameter as true and false beside the other types', (_, parameter) => {
    const pair = (before: unknown, after: unknown) => verdicts(parameter, before, after);
    // The text `abc` is in the new list only.
    expect(pair(flags, open)).toEqual(wider);
    expect(pair(flags, { anyOf: [string, integer] })).toEqual(wider);
    expect(pair(flags, { type: ['boolean', 'number'] })).toEqual(wider);
    // The new list refuses the text `abc`.
    expect(pair(string, flags)[0]).toBe('breaking');
    // The list is the same as its `anyOf` spelling.
    expect(pair(flags, { anyOf: [boolean, integer] })).toEqual(noChange);
    expect(pair(flags, { anyOf: [words, integer] })).toEqual(noChange);
    expect(pair(boolean, flags)).toEqual(wider);
    expect(pair(integer, flags)).toEqual(wider);
    expect(pair({ ...flags, minimum: 2 }, flags)).toEqual(wider);
    // A string rule does not apply to a boolean or to an integer.
    expect(pair(flags, { ...flags, maxLength: 1 })).toEqual(noChange);
    expect(pair(flags, { ...flags, pattern: '^a' })).toEqual(noChange);
    // `true` and `false` are strings too.
    expect(pair({ type: ['boolean', 'string'] }, string)).toEqual(noChange);
    // The boolean `true` has no length. The string `true` has four characters.
    expect(pair({ type: ['boolean', 'string'], minLength: 5 }, { type: 'string', minLength: 5 })).toEqual(narrower);
    // Each text of a finite sender needs one type of the list.
    expect(pair({ enum: [true, 1] }, flags)).toEqual(wider);
    expect(pair({ enum: [1, '1'] }, flags)).toEqual(wider);
    expect(pair({ type: 'string', enum: ['true'] }, flags)).toEqual(wider);
    expect(pair({ type: 'string', enum: ['abc'] }, flags)).toEqual(breaking);
    // An open integer is not in a finite set.
    expect(pair(flags, { enum: [true, false, 1, 2] })).toEqual(narrower);
    // The order of the types in a list does not change the result.
    const reversed = { type: ['integer', 'boolean'] };
    expect(pair(flags, reversed)).toEqual(noChange);
    expect(pair(reversed, { type: ['integer', 'string'] })).toEqual(wider);
    expect(pair(reversed, { anyOf: [integer, words] })).toEqual(noChange);
  });

  it.each(parameters)('gives the empty text to the null of the list of a %s parameter', (_, parameter) => {
    const pair = (before: unknown, after: unknown) => verdicts(parameter, before, after);
    const nullable = { type: ['boolean', 'integer', 'null'] };
    expect(pair(nullable, { type: ['string', 'integer', 'null'] })).toEqual(wider);
    // The empty text goes.
    expect(pair(nullable, flags)).toEqual(narrower);
    // Null and the empty string are one text.
    expect(pair({ enum: [null] }, nullable)).toEqual(wider);
    expect(pair({ enum: [''] }, nullable)).toEqual(wider);
    expect(pair({ enum: [null, ''] }, nullable)).toEqual(wider);
    expect(pair({ enum: [''] }, flags)).toEqual(breaking);
  });

  it('keeps null apart from the empty string where the style has no empty text', () => {
    const piped = { in: 'query', style: 'pipeDelimited' };
    const nullable = { type: ['boolean', 'integer', 'null'] };
    expect(verdicts(piped, nullable, { type: ['string', 'integer', 'null'] })).toEqual(wider);
    expect(verdicts(piped, { enum: [null] }, nullable)).toEqual(wider);
    expect(verdicts(piped, { enum: [''] }, nullable)).toEqual(breaking);
  });

  it.each(levels)('reads number and integer in one list of %s as one part', (_, at) => {
    const pair = (before: unknown, after: unknown) => verdicts({ in: 'query' }, at(before), at(after));
    const list = (...type: string[]) => ({ type });
    // Each integer is a number. The `number` part of the first list is
    // `number` and `integer` again, and the comparison must not split it again.
    expect(pair(list('boolean', 'number', 'integer'), list('boolean', 'number'))).toEqual(noChange);
    expect(pair(list('integer', 'number', 'boolean'), list('number', 'boolean'))).toEqual(noChange);
    expect(pair(list('number', 'integer'), list('boolean', 'number'))).toEqual(wider);
    expect(pair(list('number', 'integer'), list('boolean', 'number', 'integer'))).toEqual(wider);
    // The text `1.5` goes.
    expect(pair(list('boolean', 'number', 'integer'), list('boolean', 'integer'))).toEqual(narrower);
    expect(pair(list('number', 'integer'), list('boolean', 'integer'))).toEqual(breaking);
    // A limit stays with each part.
    const limited = { type: ['boolean', 'number', 'integer'], minimum: 1 };
    expect(pair(limited, list('boolean', 'number'))).toEqual(wider);
    expect(pair(list('boolean', 'number', 'integer', 'string'), list('boolean', 'number', 'string'))).toEqual(noChange);
  });

  it('reads number and integer in one list for a value that the API sends', () => {
    const [before, after] = [{ type: ['boolean', 'number', 'integer'] }, { type: ['boolean', 'number'] }];
    expect(sent(before, after)).toEqual([...noChange, ...noChange]);
    expect(sent(before, { type: ['boolean', 'integer'] })).toEqual([...wider, ...wider]);
    const nullable = { type: ['boolean', 'number', 'integer', 'null'] };
    expect(verdicts({ in: 'header' }, nullable, { type: ['boolean', 'number', 'null'] })).toEqual(noChange);
    expect(verdicts({ in: 'query', style: 'pipeDelimited' }, nullable, { type: ['boolean', 'number'] })).toEqual(
      narrower,
    );
  });

  it('reads a list that holds boolean beside array or object', () => {
    const query = { in: 'query' };
    const either = (type: string, items: unknown) => ({ type: [type, 'array'], items });
    // The text `abc` is new: it is not a list of integers.
    expect(verdicts(query, either('boolean', integer), either('string', integer))).toEqual(wider);
    // The safe side; the texts would permit no change. The text `abc` is
    // also the array `["abc"]`, and the comparison has no rule for that.
    expect(verdicts(query, either('boolean', string), either('string', string))).toEqual(wider);
    // The items and the property values of the other type keep their text.
    expect(verdicts(query, either('boolean', boolean), either('boolean', words))).toEqual(noChange);
    const record = (tame: unknown) => ({ type: ['boolean', 'object'], properties: { tame } });
    expect(verdicts(query, record(boolean), record(words))).toEqual(noChange);
    expect(verdicts(query, record(boolean), record(integer))).toEqual(breaking);
  });

  it('keeps the JSON types of a list two levels down', () => {
    // OpenAPI defines no text for an item of an item.
    const deep = (schema: unknown) => list(list(schema));
    expect(verdicts({ in: 'query' }, deep(flags), deep(open))).toEqual(breaking);
    expect(verdicts({ in: 'query' }, deep(flags), deep({ anyOf: [words, integer] }))).toEqual(breaking);
    expect(verdicts({ in: 'query' }, deep(flags), deep(structuredClone(flags)))).toEqual(noChange);
  });

  it('applies the rule to a response header and to a webhook parameter', () => {
    // The API is the sender: the new list can send the text `abc`.
    expect(sent(flags, open)).toEqual([...narrower, ...narrower]);
    expect(sent(flags, { anyOf: [words, integer] })).toEqual([...noChange, ...noChange]);
  });

  it('reads the list through a reference, an allOf member and a union member', () => {
    const query = { in: 'query' };
    const ref = { $ref: '#/components/schemas/Flag' };
    const components = (schema: unknown) => ({ ...doc, components: { schemas: { Flag: schema } } });
    expect(verdicts(query, ref, ref, components(flags), components(open))).toEqual(wider);
    const member = (schema: unknown) => ({ allOf: [schema, { description: 'A flag or a count' }] });
    expect(verdicts(query, member(flags), member(open))).toEqual(wider);
    const variant = (schema: unknown) => ({ oneOf: [schema, list(string)] });
    expect(verdicts(query, variant(flags), variant(open))).toEqual(wider);
  });

  it('keeps a nullable boolean of OpenAPI 3.0 as it is', () => {
    const version = { openapi: '3.0.3' };
    const before = { type: 'boolean', nullable: true };
    const after = { type: 'string', nullable: true, enum: ['false', 'true', null] };
    expect(verdicts({ in: 'query' }, before, after, version, version)).toEqual(noChange);
  });

  it('keeps JSON types for a parameter with content and for a request body', () => {
    expect(parameterVerdict(doc, content(flags), doc, content(open), 'request')).toBe('breaking');
    expect(parameterVerdict(doc, content(open), doc, content(flags), 'request')).toBe('breaking');
    expect(schemaVerdict(doc, flags, doc, open, 'request')).toBe('breaking');
    expect(schemaVerdict(doc, open, doc, flags, 'request')).toBe('breaking');
  });
});

describe('a not or an if that stays in a value with a text (#1064)', () => {
  const query = { in: 'query' };

  it.each(parameters)(
    'keeps the JSON types of a %s parameter value when the two schemas keep a rule',
    (_, parameter) => {
      const pair = (before: unknown, after: unknown) => verdicts(parameter, before, after);
      // The `if` matches the boolean `true`, and not the string 'true'.
      expect(pair({ ...boolean, ...conditional }, { ...words, ...conditional })).toEqual(breaking);
      expect(
        pair({ ...boolean, if: { const: false }, else: false }, { ...words, if: { const: false }, else: false }),
      ).toEqual(breaking);
      // `multipleOf` passes for each string, so the new schema accepts no value.
      expect(pair({ ...ones, ...odd }, { ...digits, ...odd })).toEqual(breaking);
      expect(pair({ ...ones, not: { minimum: 2 } }, { ...digits, not: { minimum: 2 } })).toEqual(breaking);
      // The rule can be in an `allOf` member, and the two rules can be different rules.
      expect(pair({ allOf: [boolean, conditional] }, { allOf: [words, conditional] })).toEqual(breaking);
      expect(pair({ ...boolean, ...conditional }, { allOf: [words, conditional] })).toEqual(breaking);
      expect(pair({ ...boolean, ...conditional }, { ...words, ...odd })).toEqual(breaking);
      const twice = (schema: Schema) => ({ allOf: [{ ...schema, not: flag }, { not: { type: 'null' } }] });
      expect(pair(twice(boolean), twice(words))).toEqual(breaking);
      // The same schema in the two documents is no change.
      expect(pair({ ...boolean, ...conditional }, { ...boolean, ...structuredClone(conditional) })).toEqual(noChange);
      expect(pair({ ...ones, ...odd }, { ...ones, ...structuredClone(odd) })).toEqual(noChange);
    },
  );

  it.each(parameters)(
    'applies a not with a constant to the values of a %s parameter, then reads the text',
    (_, parameter) => {
      const pair = (before: unknown, after: unknown) => verdicts(parameter, before, after);
      // The new `not` excludes no string, so the text `true` is new.
      expect(pair({ ...boolean, not: flag }, { ...words, not: flag })).toEqual(wider);
      expect(pair({ ...boolean, not: flag }, { ...words, not: { const: 'true' } })).toEqual(noChange);
      expect(pair({ ...boolean, not: { type: 'string' } }, { ...words, not: { type: 'boolean' } })).toEqual(noChange);
      // Null and the empty string are one text beside such a `not`.
      const named = { not: { const: 'x' } };
      expect(pair({ type: ['string', 'null'], ...named }, { type: 'string', ...named })).toEqual(noChange);
    },
  );

  it.each(levels)('keeps the text comparison of %s when one schema only keeps a rule', (_, at) => {
    const pair = (before: unknown, after: unknown) => verdicts(query, at(before), at(after));
    // The rule of the old schema removes the text `true`, and the new schema accepts it.
    expect(pair({ ...boolean, ...conditional }, words)).toEqual(wider);
    expect(pair({ ...boolean, ...conditional }, string)).toEqual(wider);
    expect(pair({ ...ones, ...odd }, digits)).toEqual(wider);
    // The rule of the new schema is a limit that the old schema does not have.
    expect(pair(boolean, { ...words, ...conditional })).toEqual(narrower);
    expect(pair(ones, { ...digits, ...odd })).toEqual(narrower);
    // A rule that accepts each value is no limit.
    expect(pair({ ...boolean, ...when(flag, true) }, words)).toEqual(noChange);
    expect(pair(boolean, { ...words, ...when({ const: 'x' }, true) })).toEqual(noChange);
    expect(pair(boolean, { ...words, not: false })).toEqual(noChange);
  });

  it.each(levels)('keeps the JSON types of %s when the two schemas keep a rule', (_, at) => {
    const pair = (before: unknown, after: unknown) => verdicts(query, at(before), at(after));
    expect(pair({ ...boolean, ...conditional }, { ...words, ...conditional })).toEqual(breaking);
    expect(pair({ ...ones, ...odd }, { ...digits, ...odd })).toEqual(breaking);
    expect(pair({ ...boolean, ...conditional }, { ...boolean, ...structuredClone(conditional) })).toEqual(noChange);
  });

  it('keeps the JSON types of a value two levels down', () => {
    // OpenAPI defines no text for an item of an item.
    const deep = (schema: unknown) => list(list(schema));
    expect(verdicts(query, deep({ ...boolean, ...conditional }), deep({ ...words, ...conditional }))).toEqual(breaking);
    expect(verdicts(query, deep({ ...boolean, ...conditional }), deep(words))).toEqual(breaking);
    expect(verdicts(query, deep({ ...boolean, ...conditional }), deep({ ...boolean, ...conditional }))).toEqual(
      noChange,
    );
  });

  it('gives a pair with a rule on one side the text verdict of the pair without the rule', () => {
    // The safe side; the texts would permit additive. The text comparison
    // reads the text `true` as a string, and the new schema has `maxLength`.
    const short = { maxLength: 1 };
    for (const at of [list, fields, map]) {
      expect(verdicts(query, at(boolean), at(short))).toEqual(breaking);
      expect(verdicts(query, at({ ...boolean, ...conditional }), at(short))).toEqual(breaking);
    }
  });

  it('keeps the JSON type of null beside an if on the two sides', () => {
    const named = when({ const: 'a' }, false);
    // The safe side; the texts would permit no change. Null and the empty
    // string are one text, and the `if` matches none of the two.
    expect(verdicts(query, { type: ['string', 'null'], ...named }, { type: 'string', ...named })).toEqual(narrower);
  });

  it('compares the default as JSON beside a rule that stays on the two sides', () => {
    const some = { not: { maxItems: 0 } };
    const numbers = (rest: Schema) => ({ type: 'array', items: integer, ...rest });
    // The safe side; the texts would permit no change. `[1]` and `["1"]`
    // are the text `1`, and the rule reads the length of the array only.
    expect(verdicts(query, numbers({ ...some, default: [1] }), numbers({ ...some, default: ['1'] }))).toEqual(breaking);
    // Without the rule, the default compares by its text.
    expect(verdicts(query, numbers({ default: [1] }), numbers({ default: ['1'] }))).toEqual(noChange);
  });

  it('applies the rule to a response header and to a webhook parameter', () => {
    const all = [...breaking, ...breaking];
    expect(sent({ ...boolean, ...conditional }, { ...words, ...conditional })).toEqual(all);
    expect(sent({ ...ones, ...odd }, { ...digits, ...odd })).toEqual(all);
    // The API is the sender: the new schema has no rule and sends the text `true`.
    expect(sent({ ...boolean, ...conditional }, words)).toEqual([...narrower, ...narrower]);
  });

  it.each(['3.0.3', '3.1.0'])('reads a not behind a reference (OpenAPI %s)', (openapi) => {
    const version = { openapi };
    const code = { $ref: '#/components/schemas/Code' };
    const components = (schema: unknown) => ({ openapi, components: { schemas: { Code: schema } } });
    const [before, after] = [
      { ...ones, ...odd },
      { ...digits, ...odd },
    ];
    for (const [, parameter] of parameters) {
      expect(verdicts(parameter, before, after, version, version)).toEqual(breaking);
      expect(verdicts(parameter, code, code, components(before), components(after))).toEqual(breaking);
      expect(verdicts(parameter, code, code, components(before), components(digits))).toEqual(wider);
    }
    expect(sent(before, after, version)).toEqual([...breaking, ...breaking]);
  });

  it('keeps JSON types for a parameter with content and for a request body', () => {
    const [before, after] = [
      { ...boolean, ...conditional },
      { ...words, ...conditional },
    ];
    expect(parameterVerdict(doc, content(before), doc, content(after), 'request')).toBe('breaking');
    expect(parameterVerdict(doc, content(before), doc, content(words), 'request')).toBe('breaking');
    expect(schemaVerdict(doc, before, doc, after, 'request')).toBe('breaking');
    expect(schemaVerdict(doc, before, doc, words, 'request')).toBe('breaking');
  });
});

describe('located entries of a parameter value (#1064)', () => {
  type Parameter = Schema & { name: string; in: string };
  const filter = (schema: unknown, location = 'query'): Parameter => ({ name: 'filter', in: location, schema });
  const root = '/paths/~1pets/get/parameters/0/schema';

  async function load(parameter: Parameter, openapi = '3.1.0') {
    const operation = { operationId: 'listPets', parameters: [parameter], responses: { 204: { description: 'OK' } } };
    const document = { openapi, info: { title: 'Pets', version: '1' }, paths: { '/pets': { get: operation } } };
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
      transformSpec: () => document,
    });
    return { doc: document, spec };
  }
  const located = (changes: ReturnType<typeof diffWire>['changes']) =>
    changes.map((change) => [change.classification, change.keyword, change.oldPointer, change.newPointer]);
  const at = (keyword: string) => `${root}/${keyword}`;

  it.each(['query', 'header', 'cookie'])('locates the edit of a type list of a %s parameter', async (location) => {
    const old = await load(filter(flags, location));
    const next = await load(filter(open, location));
    expect(located(diffWire(old, next, true).changes)).toEqual([['additive', 'type', at('type'), at('type')]]);
    expect(located(diffWire(next, old, true).changes)).toEqual([['breaking', 'type', at('type'), at('type')]]);
    // The list and its `anyOf` spelling accept the same texts.
    const union = await load(filter({ anyOf: [words, integer] }, location));
    expect(diffWire(old, union, true).changes).toEqual([]);
    expect(diffWire(union, old, true).changes).toEqual([]);
  });

  it.each(['3.0.3', '3.1.0'])('locates the retype beside a rule that stays (OpenAPI %s)', async (openapi) => {
    const old = await load(filter({ ...ones, ...odd }), openapi);
    const next = await load(filter({ ...digits, ...odd }), openapi);
    const edits = [
      ['breaking', 'type', at('type'), at('type')],
      ['breaking', 'enum', at('enum'), at('enum')],
    ];
    expect(located(diffWire(old, next, true).changes)).toEqual(edits);
    expect(located(diffWire(next, old, true).changes)).toEqual(edits);
    const same = await load(filter({ ...ones, ...structuredClone(odd) }), openapi);
    expect(diffWire(old, same, true).changes).toEqual([]);
  });

  it('names the retype and the rule together when the new schema has no rule', async () => {
    const old = await load(filter({ ...ones, ...odd }));
    const next = await load(filter(digits));
    // The retype alone is a break beside the rule. The three edits together are additive.
    expect(located(diffWire(old, next, true).changes)).toEqual([
      ['additive', 'type', at('type'), at('type')],
      ['additive', 'enum', at('enum'), at('enum')],
      ['additive', 'not', at('not'), undefined],
    ]);
    expect(diffWire(next, old, true).changes.map((change) => change.classification)).toEqual([
      'breaking',
      'breaking',
      'breaking',
    ]);
  });
});
