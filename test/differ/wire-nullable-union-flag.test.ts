import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffWire } from '../../src/differ/wire.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';
import { parseSpec } from '../../src/parser/parse.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const number = { type: 'number' };
const boolean = { type: 'boolean' };
const nil = { type: 'null' };
const nullableString = { type: 'string', nullable: true };
const keywords = ['anyOf', 'oneOf'] as const;
type Doc = Record<string, unknown>;
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const schemas = (entries: object = {}, openapi = '3.0.3') => ({ openapi, components: { schemas: entries } });

/** The request verdict and the response verdict, each in the two directions. */
function verdicts(
  oldDoc: Doc,
  before: unknown,
  newDoc: Doc,
  after: unknown,
  parameter?: Parameters<typeof schemaVerdict>[5],
) {
  return (['request', 'response'] as const).flatMap((side) => [
    schemaVerdict(oldDoc, before, newDoc, after, side, parameter),
    schemaVerdict(newDoc, after, oldDoc, before, side, parameter),
  ]);
}
const same = [undefined, undefined, undefined, undefined];
// The new schema accepts fewer values, or it accepts more values.
const narrower = ['breaking', 'additive', 'additive', 'breaking'];
const wider = ['additive', 'breaking', 'breaking', 'additive'];
// The comparison shows no direction.
const unproven = ['breaking', 'breaking', 'breaking', 'breaking'];

describe.each(keywords)('the 3.0 nullable flag of a %s with no type (#1062)', (keyword) => {
  const union = { [keyword]: [string, integer] };
  const flagged = { ...union, nullable: true };
  const old = schemas({ Flagged: flagged, Union: union });
  // The type and the flagged union are in two schema objects.
  const apart = [
    { type: 'string', allOf: [flagged] },
    { type: 'string', allOf: [ref('Flagged')] },
    { allOf: [flagged, string] },
    { allOf: [string, flagged] },
    { allOf: [flagged, { maxLength: 9 }, string] },
    { ...flagged, allOf: [string] },
    { type: 'string', [keyword]: [flagged] },
    { type: 'string', [keyword]: [ref('Flagged')] },
  ];

  it.each(apart)('does not add null to a type from another schema object: %j', (before) => {
    const limit = 'maxLength' in (before.allOf?.[1] ?? {}) ? { maxLength: 9 } : {};
    // The type has no flag, so null does not pass.
    expect(verdicts(old, before, old, { ...string, ...limit })).toEqual(same);
    // Null is then a new value of the nullable string.
    expect(verdicts(old, before, old, { ...nullableString, ...limit })).toEqual(wider);
  });

  it('keeps null when the type has the flag', () => {
    for (const before of [
      { type: 'string', nullable: true, allOf: [flagged] },
      { type: 'string', nullable: true, allOf: [ref('Flagged')] },
      { allOf: [nullableString, flagged] },
      { allOf: [flagged, nullableString] },
      { allOf: [nullableString, nullableString, flagged] },
      { ...flagged, allOf: [nullableString] },
    ]) {
      expect(verdicts(old, before, old, nullableString)).toEqual(same);
      expect(verdicts(old, before, old, string)).toEqual(narrower);
    }
  });

  it('keeps the flag of the union beside a schema object with no type', () => {
    const limited = { ...union, maxLength: 5 };
    expect(verdicts(old, { allOf: [flagged, { maxLength: 5 }] }, old, limited)).toEqual(narrower);
    expect(verdicts(old, { allOf: [{ maxLength: 5 }, flagged] }, old, { ...limited, nullable: true })).toEqual(same);
    expect(verdicts(old, { allOf: [ref('Flagged')] }, old, { allOf: [ref('Union')] })).toEqual(narrower);
    expect(verdicts(old, { allOf: [ref('Flagged')] }, old, flagged)).toEqual(same);
    expect(verdicts(old, flagged, old, union)).toEqual(narrower);
  });

  it('keeps a flag that has no type and no union beside it', () => {
    // That flag is the flag of the whole conjunction, in each order of the members.
    for (const before of [
      { nullable: true, allOf: [union, string] },
      { nullable: true, allOf: [string, union] },
      { nullable: true, allOf: [ref('Union'), string] },
      { nullable: true, allOf: [flagged, string] },
      { allOf: [union, { nullable: true }, string] },
      { allOf: [{ nullable: true }, union, string] },
    ]) {
      expect(verdicts(old, before, old, nullableString)).toEqual(same);
      expect(verdicts(old, before, old, string)).toEqual(narrower);
    }
    expect(verdicts(old, { nullable: true, allOf: [union] }, old, flagged)).toEqual(same);
    expect(verdicts(old, { nullable: true, allOf: [union] }, old, union)).toEqual(narrower);
  });

  it('reads a flag beside a type as null for the schema, also beside a union in an allOf member', () => {
    // This test holds a reading, and not the text of OpenAPI 3.0.3. The
    // comparison and the parser read a flag beside a `type` as null for the
    // schema. The union in the `allOf` member has no flag, and its members
    // refuse null. OpenAPI 3.0.3 says that "other Schema Object constraints
    // retain their defined behavior, and therefore may disallow the use of
    // null as a value". Thus a strict reader refuses null in `before`.
    const before = { type: 'string', nullable: true, allOf: [union] };
    expect(verdicts(old, before, old, nullableString)).toEqual(same);
    // The second schema accepts null in the two readings: its type has the
    // flag, and the union below has the flag. For a strict reader, null is
    // a new value there, and the comparison gives no entry.
    expect(verdicts(old, before, old, { type: 'string', nullable: true, [keyword]: [flagged] })).toEqual(same);
    expect(verdicts(old, before, old, string)).toEqual(narrower);
  });

  it('gives the same verdict in a field, in the items of an array and in a JSON parameter', () => {
    const before = { type: 'string', allOf: [flagged] };
    const field = (title: object) => ({ type: 'object', required: ['title'], properties: { title } });
    const items = (schema: object) => ({ type: 'array', items: schema });
    for (const site of [field, items]) {
      expect(verdicts(old, site(before), old, site(string))).toEqual(same);
      expect(verdicts(old, site(before), old, site(nullableString))).toEqual(wider);
    }
    const json = { content: true };
    expect(verdicts(old, before, old, string, json)).toEqual(same);
    expect(verdicts(old, before, old, nullableString, json)).toEqual(wider);
  });

  it('compares a parameter with a `schema` as text', () => {
    // Null has the empty text there, and an integer does not have that text.
    const values = { [keyword]: [integer, boolean], nullable: true };
    const before = { type: 'integer', allOf: [values] };
    const style = { style: 'form' };
    expect(verdicts(old, before, old, integer, style)).toEqual(same);
    expect(verdicts(old, before, old, { ...integer, nullable: true }, style)).toEqual(wider);
  });

  it('does not add null to the type of an object', () => {
    const pet = (kind: string) => ({
      type: 'object',
      required: ['kind'],
      properties: { kind: { type: 'string', enum: [kind] } },
    });
    const pets = (beside: object) =>
      schemas({ Cat: pet('cat'), Dog: pet('dog'), Pet: { [keyword]: [ref('Cat'), ref('Dog')], ...beside } });
    const body = { type: 'object', allOf: [ref('Pet')] };
    expect(verdicts(pets({ nullable: true }), body, pets({}), body)).toEqual(same);
  });
});

describe('the 3.0 nullable flag in an OpenAPI 3.1 document (#1062)', () => {
  const flagged = { anyOf: [string, integer], nullable: true };
  const doc = schemas({ Flagged: flagged }, '3.1.0');

  it('does not add null to a type from another schema object', () => {
    expect(verdicts(doc, { type: 'string', allOf: [flagged] }, doc, string)).toEqual(same);
    // A keyword beside a reference applies with the target.
    expect(verdicts(doc, { ...ref('Flagged'), type: 'string' }, doc, string)).toEqual(same);
    expect(verdicts(doc, { ...ref('Flagged'), type: 'string' }, doc, { type: ['string', 'null'] })).toEqual(wider);
  });

  it('keeps the results of a type list and of a null member', () => {
    const union = { anyOf: [string, integer] };
    expect(verdicts(doc, { type: ['string', 'null'], allOf: [union] }, doc, string)).toEqual(same);
    expect(verdicts(doc, { type: 'string', allOf: [{ anyOf: [string, integer, nil] }] }, doc, string)).toEqual(same);
    expect(verdicts(doc, { type: ['string', 'null'], allOf: [flagged] }, doc, { type: ['string', 'null'] })).toEqual(
      same,
    );
    expect(verdicts(doc, { anyOf: [string, nil] }, doc, string)).toEqual(narrower);
    expect(verdicts(doc, { type: ['string', 'null'] }, doc, string)).toEqual(narrower);
  });

  it('gives no change from the 3.0 spelling to the 3.1 spelling', () => {
    const old = schemas({});
    const members = { anyOf: [string, integer, nil] };
    expect(verdicts(old, { type: 'string', allOf: [flagged] }, doc, { type: 'string', allOf: [members] })).toEqual(
      same,
    );
    expect(verdicts(old, flagged, doc, members)).toEqual(same);
    expect(verdicts(old, nullableString, doc, { type: ['string', 'null'] })).toEqual(same);
  });
});

describe('a oneOf with the 3.0 nullable flag and members that share values (#1062)', () => {
  const old = schemas({ Name: nullableString });
  // An integer matches the two number members. Thus the comparison must
  // show that the two unions have the same members.
  const shared = (member: unknown, beside: object = {}) => ({ oneOf: [number, integer, member], ...beside });

  it.each([
    nullableString,
    ref('Name'),
    { enum: ['a', null] },
    { maxLength: 3 },
    { anyOf: [nullableString, boolean] },
    { allOf: [nullableString] },
    {},
    true,
  ])('is the same without the flag when one member accepts null: %j', (member) => {
    expect(verdicts(old, shared(member, { nullable: true }), old, shared(member))).toEqual(same);
  });

  it('is the same in a field and through a component', () => {
    const field = (title: object) => ({ type: 'object', properties: { title } });
    const before = shared(nullableString, { nullable: true });
    expect(verdicts(old, field(before), old, field(shared(nullableString)))).toEqual(same);
    const named = schemas({ Value: before, Plain: shared(nullableString) });
    expect(verdicts(named, ref('Value'), named, ref('Plain'))).toEqual(same);
  });

  it('is the same with the flag in the two unions', () => {
    const before = shared(nullableString, { nullable: true });
    expect(verdicts(old, before, old, { ...before, description: 'A value.' })).toEqual(same);
  });

  it('stays breaking when two members accept null', () => {
    // Only the flag lets null pass: without it, null matches two members.
    const two = { oneOf: [nullableString, { ...integer, nullable: true }] };
    expect(verdicts(old, { ...two, nullable: true }, old, two)).toEqual(unproven);
    const more = { oneOf: [number, integer, nullableString, { ...boolean, nullable: true }] };
    expect(verdicts(old, { ...more, nullable: true }, old, more)).toEqual(unproven);
  });

  it('stays breaking when no member accepts null', () => {
    // The flag is then the only way for null.
    expect(verdicts(old, shared(string, { nullable: true }), old, shared(string))).toEqual(unproven);
    expect(verdicts(old, shared(false, { nullable: true }), old, shared(false))).toEqual(unproven);
  });

  it('stays breaking when the comparison cannot show that a member accepts null', () => {
    for (const member of [
      { ...nullableString, not: { enum: ['x'] } },
      { ...nullableString, if: { minLength: 2 }, else: { maxLength: 4 } },
      ref('Missing'),
    ])
      expect(verdicts(old, shared(member, { nullable: true }), old, shared(member))).toEqual(unproven);
  });

  it('reads each member with the rules beside the union', () => {
    // The enum beside the union takes null away from the string member.
    // Thus no member accepts null, and only the flagged union accepts it.
    const closed = [1.5, 2, 'a'];
    const before = shared(nullableString, { nullable: true, enum: closed });
    expect(verdicts(old, before, old, shared(nullableString, { enum: closed }))).toEqual(unproven);
    const open = [1.5, 2, 'a', null];
    const kept = shared(nullableString, { nullable: true, enum: open });
    expect(verdicts(old, kept, old, shared(nullableString, { enum: open }))).toEqual(same);
  });

  it('is the same as the list with a null member in an OpenAPI 3.1 document', () => {
    // The flag is one more member that accepts only null, as before.
    const next = schemas({}, '3.1.0');
    const listed = { oneOf: [number, integer, string, nil] };
    expect(verdicts(old, shared(string, { nullable: true }), next, listed)).toEqual(same);
    expect(verdicts(old, shared(string), next, listed)).toEqual(unproven);
  });

  it.each([true, false, null, 3, 'text', [string], {}, ref('Missing'), ref('Loop'), ref('Plain')])(
    'gives a verdict for the member %j',
    (member) => {
      // The two components name themselves as a member.
      const loop = schemas({
        Loop: { oneOf: [number, integer, ref('Loop')], nullable: true },
        Plain: { oneOf: [number, integer, ref('Plain')] },
      });
      const before = { oneOf: [number, integer, member], nullable: true };
      const after = { oneOf: [number, integer, member] };
      expect(() => verdicts(loop, before, loop, after)).not.toThrow();
      expect(() => verdicts(loop, ref('Loop'), loop, after)).not.toThrow();
    },
  );
});

describe('a conjunction with a value that is not a flag or not a union (#1062)', () => {
  const old = schemas({ Loop: { allOf: [ref('Loop'), string], anyOf: [string, ref('Loop')], nullable: true } });
  const odd = [true, false, null, 3, 'text', [string], {}, ref('Missing'), ref('Loop')];

  it.each(odd)('gives a verdict for `nullable: %j`', (value) => {
    for (const keyword of keywords) {
      const before = { type: 'string', allOf: [{ [keyword]: [string, integer], nullable: value }] };
      expect(() => verdicts(old, before, old, string)).not.toThrow();
      expect(() => verdicts(old, { nullable: value, allOf: [before] }, old, string)).not.toThrow();
    }
  });

  it.each(odd)('gives a verdict for a union keyword with the value %j beside the flag', (value) => {
    for (const keyword of keywords) {
      const member = { [keyword]: value, nullable: true };
      expect(() => verdicts(old, { type: 'string', allOf: [member] }, old, string)).not.toThrow();
      expect(() => verdicts(old, { allOf: [member, { maxLength: 5 }, string] }, old, string)).not.toThrow();
    }
  });

  it('reads only `true` as the flag of a union', () => {
    for (const value of [false, null, 1, 'true', [true], { nullable: true }]) {
      const before = { type: 'string', allOf: [{ anyOf: [string, integer], nullable: value }] };
      expect(verdicts(old, before, old, string)).toEqual(same);
      expect(verdicts(old, { anyOf: [string, integer], nullable: value }, old, { anyOf: [string, integer] })).toEqual(
        same,
      );
    }
  });
});

async function load(doc: Doc) {
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

/** One schema in a request body and a response body, in a JSON parameter, and in the bodies of a callback. */
function notes(schema: object, components: object = {}) {
  const content = { 'application/json': { schema } };
  const inbound = {
    post: { requestBody: { content }, responses: { 200: { description: 'Received.', content } } },
  };
  return load({
    openapi: '3.0.3',
    info: { title: 'Notes', version: '1.0.0' },
    paths: {
      '/notes': {
        post: {
          operationId: 'createNote',
          parameters: [{ name: 'filter', in: 'query', content }],
          requestBody: { required: true, content },
          responses: { 200: { description: 'A note.', content } },
          callbacks: { onNote: { '{$request.query.url}': inbound } },
        },
      },
    },
    components: { schemas: components },
  });
}

const located = (report: ReturnType<typeof diffWire>) =>
  report.changes.map(({ kind, classification, keyword, oldPointer, newPointer }) => ({
    kind,
    classification,
    keyword,
    ...(oldPointer && { oldPointer }),
    ...(newPointer && { newPointer }),
  }));

describe('the HTTP report for the 3.0 nullable flag of a union with no type (#1062)', () => {
  const flagged = { anyOf: [string, integer], nullable: true };

  it('has no entry when the flag does not reach the type', async () => {
    const plain = await notes(string);
    for (const before of [
      await notes({ type: 'string', allOf: [flagged] }),
      await notes({ type: 'string', allOf: [ref('Flagged')] }, { Flagged: flagged }),
      await notes({ allOf: [flagged, string] }),
      await notes({ type: 'string', anyOf: [flagged] }),
    ]) {
      expect(diffWire(before, plain, true).changes).toEqual([]);
      expect(diffWire(plain, before, true).changes).toEqual([]);
    }
  });

  it('has one entry at the flag that adds null to the type', async () => {
    const old = await notes({ type: 'string', allOf: [flagged] });
    const next = await notes(nullableString);
    const flag = (path: string) => path + '/content/application~1json/schema/nullable';
    const operation = '/paths/~1notes/post';
    const callback = operation + '/callbacks/onNote/{$request.query.url}/post';
    const added = located(diffWire(old, next, true));
    expect(added).toEqual([
      {
        kind: 'parameter-changed',
        classification: 'additive',
        keyword: 'nullable',
        newPointer: flag(operation + '/parameters/0'),
      },
      {
        kind: 'request-body-changed',
        classification: 'additive',
        keyword: 'nullable',
        newPointer: flag(operation + '/requestBody'),
      },
      {
        kind: 'response-body-changed',
        classification: 'breaking',
        keyword: 'nullable',
        newPointer: flag(operation + '/responses/200'),
      },
      // The client receives the request of a callback, and it sends the response.
      {
        kind: 'request-body-changed',
        classification: 'breaking',
        keyword: 'nullable',
        newPointer: flag(callback + '/requestBody'),
      },
      {
        kind: 'response-body-changed',
        classification: 'additive',
        keyword: 'nullable',
        newPointer: flag(callback + '/responses/200'),
      },
    ]);
    // The other direction has the same entries with the other classification.
    const removed = located(diffWire(next, old, true));
    expect(removed.map(({ keyword, oldPointer }) => [keyword, oldPointer])).toEqual(
      added.map(({ keyword, newPointer }) => [keyword, newPointer]),
    );
    expect(removed.map(({ classification }) => classification)).toEqual([
      'breaking',
      'breaking',
      'additive',
      'additive',
      'breaking',
    ]);
  });
});
