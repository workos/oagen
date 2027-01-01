import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffWire } from '../../src/differ/wire.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';
import { parseSpec } from '../../src/parser/parse.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const number = { type: 'number' };
const boolean = { type: 'boolean' };
const list = { type: 'array', items: string };
const nil = { type: 'null' };
const keywords = ['anyOf', 'oneOf'] as const;
type Doc = Record<string, unknown>;
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const schemas = (entries: object = {}, openapi = '3.1.0') => ({ openapi, components: { schemas: entries } });
const pet = (kind: string) => ({
  type: 'object',
  required: ['kind'],
  properties: { kind: { type: 'string', enum: [kind] }, name: string },
});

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

describe.each(keywords)('a nested %s below the same keyword (#1062)', (keyword) => {
  const other = keyword === 'anyOf' ? 'oneOf' : 'anyOf';
  const label = { [keyword]: [string, integer] };
  const flat = { [keyword]: [string, integer, boolean] };
  const plain = schemas();
  const named = schemas({ Label: label });

  it('is the same as its own members, inline or through a reference', () => {
    expect(verdicts(plain, { [keyword]: [label, boolean] }, plain, flat)).toEqual(same);
    expect(verdicts(plain, { [keyword]: [boolean, label] }, plain, flat)).toEqual(same);
    expect(verdicts(named, { [keyword]: [ref('Label'), boolean] }, plain, flat)).toEqual(same);
    expect(verdicts(plain, { [keyword]: [label] }, plain, label)).toEqual(same);
  });

  it('is replaced at each depth', () => {
    const deep = { [keyword]: [string, integer, boolean, list] };
    expect(verdicts(plain, { [keyword]: [{ [keyword]: [label, boolean] }, list] }, plain, deep)).toEqual(same);
    const outer = schemas({ Outer: { [keyword]: [ref('Label'), boolean] }, Label: label });
    expect(verdicts(outer, { [keyword]: [ref('Outer'), list] }, plain, deep)).toEqual(same);
    expect(
      verdicts(outer, { [keyword]: [ref('Outer'), list] }, named, { [keyword]: [ref('Label'), boolean, list] }),
    ).toEqual(same);
  });

  it('lets two groupings of the same members agree', () => {
    const first = { [keyword]: [label, boolean] };
    const last = { [keyword]: [string, { [keyword]: [integer, boolean] }] };
    expect(verdicts(plain, first, plain, last)).toEqual(same);
  });

  it('is replaced below a property and below array items', () => {
    const body = (title: object) => ({ type: 'object', properties: { title, tags: { type: 'array', items: title } } });
    expect(verdicts(plain, body({ [keyword]: [label, boolean] }), plain, body(flat))).toEqual(same);
  });

  it('keeps the type split of its own members', () => {
    const before = { [keyword]: [{ [keyword]: [{ type: ['string', 'integer'] }, list] }, boolean] };
    expect(verdicts(plain, before, plain, { [keyword]: [string, integer, list, boolean] })).toEqual(same);
  });

  it('is replaced with a null member, and with a member that has the nullable flag beside its type', () => {
    const before = { [keyword]: [{ [keyword]: [string, nil] }, boolean] };
    expect(verdicts(plain, before, plain, { [keyword]: [string, nil, boolean] })).toEqual(same);
    const old = schemas({}, '3.0.3');
    const text = { type: 'string', nullable: true };
    expect(
      verdicts(old, { [keyword]: [{ [keyword]: [text, integer] }, boolean] }, old, {
        [keyword]: [text, integer, boolean],
      }),
    ).toEqual(same);
  });

  it('ignores an annotation beside the nested union, beside its reference and beside its parent', () => {
    const described = { ...label, description: 'A label.', title: 'Label', 'x-internal': true };
    expect(verdicts(plain, { [keyword]: [described, boolean] }, plain, flat)).toEqual(same);
    expect(verdicts(schemas({ Label: described }), { [keyword]: [ref('Label'), boolean] }, plain, flat)).toEqual(same);
    const beside = { [keyword]: [{ ...ref('Label'), description: 'The label.' }, boolean] };
    expect(verdicts(named, beside, plain, flat)).toEqual(same);
    const above = { [keyword]: [ref('Label'), boolean], description: 'The title.' };
    expect(verdicts(named, above, plain, flat)).toEqual(same);
    expect(verdicts(named, above, plain, { ...flat, description: 'The title.' })).toEqual(same);
  });

  it('keeps the member when a rule stands beside the nested union', () => {
    // A rule beside the member list changes what each member sends. The
    // member stays one branch, with the verdict from before this rule.
    const limited = { [keyword]: [{ ...label, maxLength: 5 }, boolean] };
    expect(verdicts(plain, limited, plain, { [keyword]: [{ ...string, maxLength: 5 }, integer, boolean] })).toEqual(
      narrower,
    );
    expect(verdicts(plain, limited, plain, flat)).toEqual(unproven);
    const listed = { [keyword]: [{ ...label, enum: ['a', 1, true] }, boolean] };
    const split = { [keyword]: [{ ...string, enum: ['a'] }, { ...integer, enum: [1] }, boolean] };
    expect(verdicts(plain, listed, plain, split)).toEqual(narrower);
  });

  it('keeps the member when a keyword that has no effect stands beside the nested union', () => {
    // The rule does not read the value of a keyword. The member stays one
    // branch, with the verdict from before this rule.
    for (const beside of [
      { unevaluatedItems: true },
      { unevaluatedProperties: true },
      { additionalProperties: true },
    ]) {
      const before = { [keyword]: [{ [keyword]: [list, integer], ...beside }, boolean] };
      expect(verdicts(plain, before, plain, { [keyword]: [list, integer, boolean] })).toEqual(narrower);
    }
  });

  it('reads a limit beside the reference to the nested union in OpenAPI 3.1 only', () => {
    const limited = { [keyword]: [{ ...ref('Label'), maxLength: 5 }, boolean] };
    const short = { [keyword]: [{ ...string, maxLength: 5 }, integer, boolean] };
    expect(verdicts(named, limited, plain, short)).toEqual(narrower);
    expect(verdicts(named, limited, plain, flat)).toEqual(unproven);
    // OpenAPI 3.0 ignores a keyword beside `$ref`, so the union has no rule.
    const old = schemas({ Label: label }, '3.0.3');
    expect(verdicts(old, limited, old, flat)).toEqual(same);
    expect(verdicts(old, limited, old, short)).toEqual(narrower);
  });

  it('keeps the member when a rule stands beside the parent', () => {
    for (const beside of [{ maxLength: 9 }, { default: 'a' }]) {
      const before = { [keyword]: [ref('Label'), boolean], ...beside };
      expect(verdicts(named, before, plain, { ...flat, ...beside })).toEqual(narrower);
    }
  });

  it('keeps each member when the nullable flag stands beside a union', () => {
    // The flag without a `type` beside it is a null member for the
    // comparison, and that reading is not exact in each place. A schema
    // with such a flag keeps the verdict from before this rule.
    const old = schemas({}, '3.0.3');
    const before = { [keyword]: [{ ...label, nullable: true }, boolean] };
    expect(verdicts(old, before, old, flat)).toEqual(narrower);
    expect(verdicts(old, before, old, { ...flat, nullable: true })).toEqual(narrower);
    expect(verdicts(old, before, plain, { [keyword]: [string, integer, boolean, nil] })).toEqual(narrower);
    // The `type` beside the parent has no flag, so the parent does not accept
    // null. The flat union with the flag accepts null.
    const typed = { ...before, type: 'string' };
    expect(verdicts(old, typed, old, { ...flat, type: 'string', nullable: true })).toEqual(narrower);
    // The flag beside the parent, and the flag in another field of one body.
    const above = { [keyword]: [label, boolean], nullable: true };
    expect(verdicts(old, above, old, { ...flat, nullable: true })).toEqual(narrower);
    const body = (title: object) => ({
      type: 'object',
      properties: { title, owner: { [keyword]: [string], nullable: true } },
    });
    expect(verdicts(old, body({ [keyword]: [label, boolean] }), old, body(flat))).toEqual(narrower);
  });

  describe('with a flag or a reference that is not in a schema', () => {
    const payload = { nullable: true };
    const sample = { type: 'object', example: payload };
    const entries = { Loop: { [keyword]: [string, ref('Loop')] }, Sample: sample };
    const docs = ['3.0.3', '3.1.0'].map((openapi) => schemas(entries, openapi));
    const body = (title: object, fields: object, beside: object = {}) => ({
      type: 'object',
      properties: { title, ...fields },
      ...beside,
    });
    const moved = (doc: Doc, fields: object, beside?: object) =>
      verdicts(doc, body({ [keyword]: [label, boolean] }, fields, beside), doc, body(flat, fields, beside));

    it.each(docs)('reads the value of an annotation, a default, a const and an enum as data', (doc) => {
      // A key `nullable` or `$ref` in such a value is a part of a payload.
      // It is not a flag and not a reference, so the nested union still moves.
      const fields = { nullable: boolean };
      for (const beside of [
        { example: payload },
        { examples: [payload] },
        { default: payload },
        { 'x-sample': payload },
        { example: ref('Loop') },
        { example: { anyOf: [ref('Loop')] } },
      ])
        expect(moved(doc, fields, beside)).toEqual(same);
      // The data is in a schema below a field, below `items`, below `allOf`
      // and in a component.
      for (const flag of [
        { enum: [payload] },
        { const: payload },
        sample,
        { type: 'array', items: sample },
        { allOf: [sample] },
        ref('Sample'),
      ])
        expect(moved(doc, { ...fields, flag })).toEqual(same);
    });

    it.each(docs)('reads a key of a map of names as a name, and not as a keyword', (doc) => {
      // A field with the name `example` has a schema. A flag in that schema,
      // or a union there that names itself, keeps each member.
      for (const name of ['example', 'examples', 'default', 'const', 'enum', 'description', 'x-owner']) {
        expect(moved(doc, { [name]: { [keyword]: [string], nullable: true } })).toEqual(narrower);
        expect(moved(doc, { [name]: ref('Loop') })).toEqual(narrower);
      }
      // A field with the name `nullable` and the schema `true` is not a flag.
      for (const map of ['properties', 'patternProperties', '$defs'])
        expect(moved(doc, { other: { type: 'object', [map]: { nullable: true } } })).toEqual(same);
    });

    it.each(docs)('keeps each member when the flag is at a place that the walk does not know', (doc) => {
      // The value of a keyword that is not known can be a schema, or a map
      // of names. The walk reads each key there, so the verdict does not change.
      for (const rule of [
        { contentSchema: { nullable: true } },
        { dependencies: { count: { nullable: true } } },
        { dependencies: { example: { nullable: true } } },
      ])
        expect(moved(doc, { other: { type: 'string', ...rule } })).toEqual(narrower);
    });
  });

  it('keeps the member when an unevaluated rule stands beside the nested union', () => {
    // An object with `a` and `b` matches the two members. The rule beside
    // the union reads the two, so the object passes. The object does not
    // pass a member that has the rule for itself.
    const first = { type: 'object', required: ['a'], properties: { a: string } };
    const second = { type: 'object', properties: { b: string } };
    const closed = (schema: object) => ({ ...schema, unevaluatedProperties: false });
    const split = { [keyword]: [closed(first), closed(second), string] };
    const beside = { [keyword]: [{ [keyword]: [first, second], unevaluatedProperties: false }, string] };
    expect(verdicts(plain, beside, plain, split)).toEqual(narrower);
    const above = { [keyword]: [{ [keyword]: [first, second] }, string], unevaluatedProperties: false };
    expect(verdicts(plain, above, plain, split)).toEqual(unproven);
  });

  it('still reports an edit of a member, a lost member and a new member', () => {
    const before = { [keyword]: [label, boolean] };
    expect(verdicts(plain, before, plain, { [keyword]: [string, { ...integer, minimum: 0 }, boolean] })).toEqual(
      narrower,
    );
    expect(
      verdicts(plain, before, plain, { [keyword]: [{ [keyword]: [string, { ...integer, minimum: 0 }] }, boolean] }),
    ).toEqual(narrower);
    expect(verdicts(plain, before, plain, { [keyword]: [string, boolean] })).toEqual(narrower);
    expect(verdicts(plain, before, plain, { [keyword]: [string, integer, boolean, list] })).toEqual(wider);
  });

  describe('with object components', () => {
    const components = { Cat: pet('cat'), Lion: pet('lion'), Dog: pet('dog') };
    const felines = { [keyword]: [ref('Cat'), ref('Lion')] };
    const nested = schemas({ ...components, Felines: felines });
    const before = { [keyword]: [ref('Felines'), ref('Dog')] };
    const after = { [keyword]: [ref('Cat'), ref('Lion'), ref('Dog')] };
    const discriminator = { propertyName: 'kind' };

    it('is replaced when its members are object components', () => {
      expect(verdicts(nested, before, schemas(components), after)).toEqual(same);
      // The other document has no component with these names.
      expect(verdicts(nested, before, plain, { [keyword]: [pet('cat'), pet('lion'), pet('dog')] })).toEqual(same);
      const edited = schemas({ ...components, Lion: { ...pet('lion'), required: ['kind', 'name'] } });
      expect(verdicts(nested, before, edited, after)).toEqual(narrower);
      // A receiver with tags reads each member as it reads the flat union.
      expect(verdicts(nested, before, schemas(components), { ...after, discriminator })).toEqual(same);
    });

    it('keeps the member when the nested union has a discriminator', () => {
      const tagged = schemas({ ...components, Felines: { ...felines, discriminator } });
      expect(verdicts(tagged, before, schemas(components), after)).toEqual(narrower);
    });

    it('keeps the member when the parent has a discriminator', () => {
      // The tag `Felines` selects one receiver for the member.
      const sending = { ...before, discriminator };
      expect(verdicts(nested, sending, schemas(components), after)).toEqual(keyword === 'anyOf' ? wider : unproven);
      expect(verdicts(nested, sending, schemas(components), { ...after, discriminator })).toEqual(unproven);
    });
  });

  it(`keeps a nested ${other} as one branch`, () => {
    const mixed = { [other]: [string, integer] };
    expect(verdicts(plain, { [keyword]: [mixed, boolean] }, plain, flat)).toEqual(narrower);
    expect(verdicts(schemas({ Label: mixed }), { [keyword]: [ref('Label'), boolean] }, plain, flat)).toEqual(narrower);
  });

  it('keeps the member when one part of it is not such a union', () => {
    // A union of the other keyword, a union with a rule, and a union with
    // the two keywords each stay one branch. Then the member that holds
    // them stays one branch too.
    const mixed = { [keyword]: [{ [keyword]: [{ [other]: [string, integer] }, list] }, boolean] };
    expect(verdicts(plain, mixed, plain, { [keyword]: [{ [other]: [string, integer] }, list, boolean] })).toEqual(
      narrower,
    );
    const ruled = { [keyword]: [{ [keyword]: [{ ...label, maxLength: 5 }, list] }, boolean] };
    expect(verdicts(plain, ruled, plain, { [keyword]: [{ ...string, maxLength: 5 }, integer, list, boolean] })).toEqual(
      narrower,
    );
    const both = { anyOf: [string, integer], oneOf: [string, integer] };
    expect(verdicts(plain, { [keyword]: [both, boolean] }, plain, flat)).toEqual(narrower);
  });

  it('keeps the member when its member list is empty', () => {
    expect(verdicts(plain, { [keyword]: [{ [keyword]: [] }] }, plain, { [keyword]: [] })).toEqual(narrower);
  });

  it('keeps the comparison of a member as one declaration', () => {
    // An open enum is one declaration: its string member alone has no receiver.
    const closed = { ...string, enum: ['a', 'b'] };
    const open = { anyOf: [closed, string] };
    expect(verdicts(plain, { [keyword]: [open, integer] }, plain, { [keyword]: [closed, integer] })).toEqual(same);
    // An unchanged union is the same union, also when its members share values.
    const shared = { [keyword]: [{ [keyword]: [number, integer] }, boolean] };
    expect(verdicts(plain, shared, plain, structuredClone(shared))).toEqual(same);
  });

  it('is replaced in a JSON parameter, and stays one branch in a text parameter', () => {
    const objects = { [keyword]: [{ [keyword]: [pet('cat'), pet('lion')] }, pet('dog')] };
    const flatObjects = { [keyword]: [pet('cat'), pet('lion'), pet('dog')] };
    expect(verdicts(plain, objects, plain, flatObjects, { content: true })).toEqual(same);
    // The text `1` is a string and an integer in a URL or a header. The
    // comparison of a union is not exact there, so the member stays.
    const expected = keyword === 'anyOf' ? narrower : unproven;
    expect(verdicts(plain, { [keyword]: [label, boolean] }, plain, flat, true)).toEqual(expected);
    expect(verdicts(plain, { [keyword]: [label, boolean] }, plain, flat, { style: 'form', required: true })).toEqual(
      expected,
    );
  });
});

describe('a nested anyOf (#1062)', () => {
  const label = { anyOf: [string, integer] };
  const flat = { anyOf: [string, integer, boolean] };
  const plain = schemas();

  it('is replaced when its members share values', () => {
    expect(verdicts(plain, { anyOf: [label, number] }, plain, { anyOf: [string, integer, number] })).toEqual(same);
    const untyped = [{ required: ['a'] }, { required: ['b'] }];
    expect(verdicts(plain, { anyOf: [{ anyOf: untyped }, string] }, plain, { anyOf: [...untyped, string] })).toEqual(
      same,
    );
  });

  it('keeps the member when a rule for unevaluated items stands beside the nested union', () => {
    // The array `['a', 1]` matches the two members, which read one item each.
    const texts = { type: 'array', contains: string };
    const counts = { type: 'array', contains: integer };
    const closed = (schema: object) => ({ ...schema, unevaluatedItems: false });
    const before = { anyOf: [{ anyOf: [texts, counts], unevaluatedItems: false }, string] };
    expect(verdicts(plain, before, plain, { anyOf: [closed(texts), closed(counts), string] })).toEqual(narrower);
  });

  it('replaces a union that two members name one time', () => {
    const named = schemas({ Label: { ...label, description: 'A label.' } });
    const before = { anyOf: [ref('Label'), { anyOf: [ref('Label'), boolean] }] };
    expect(verdicts(named, before, plain, flat)).toEqual(same);
  });

  it('does not take the members of one use for a second use that has a rule', () => {
    const named = schemas({ Label: label });
    const short = { allOf: [ref('Label'), { maxLength: 5 }] };
    const limited = { anyOf: [{ ...string, maxLength: 5 }, integer] };
    // The member without the rule sends a long string. The limited union does not accept it.
    expect(verdicts(named, { anyOf: [short, ref('Label')] }, plain, limited)).toEqual(narrower);
    expect(verdicts(named, { anyOf: [ref('Label'), short] }, plain, limited)).toEqual(narrower);
  });

  it('keeps each member when a union names itself in one of the two schemas', () => {
    // The comparison takes each source for a member of such a union, and
    // below a rule it does not end. These are the verdicts without the
    // replacement.
    const cycle = schemas({ Label: { anyOf: [string, integer, ref('Label')] } });
    expect(verdicts(cycle, { anyOf: [ref('Label'), boolean] }, plain, flat)).toEqual(narrower);
    const mutual = schemas({ Text: { anyOf: [string, ref('Count')] }, Count: { anyOf: [integer, ref('Text')] } });
    expect(verdicts(mutual, { anyOf: [ref('Text'), boolean] }, plain, flat)).toEqual(narrower);
    // One more member in the flat union. With the replacement, the two
    // directions would pass, and the new member would give no entry.
    expect(
      verdicts(cycle, { anyOf: [ref('Label'), boolean] }, plain, { anyOf: [string, integer, boolean, list] }),
    ).toEqual(narrower);
    // A nested union with an annotation names a union that names itself.
    // The two other directions have no end, before this rule also.
    const tree = schemas({ Tree: { anyOf: [string, ref('Tree')] } });
    const beside = { anyOf: [{ anyOf: [integer, ref('Tree')], description: 'A tree or a count.' }, boolean] };
    expect(schemaVerdict(tree, beside, plain, flat, 'request')).toBe('breaking');
    expect(schemaVerdict(plain, flat, tree, beside, 'response')).toBe('breaking');
    // The union that names itself is in the receiver, below a rule.
    const text = schemas({ Text: { oneOf: [string, ref('Text')], description: 'A text.' } });
    const sent = { anyOf: [{ anyOf: [string, integer] }] };
    expect(schemaVerdict(plain, sent, text, { anyOf: [string, ref('Text')] }, 'request')).toBe('breaking');
    // The union that names itself is in another field of the same body.
    // Without it, the nested union of `title` moves into its parent. The
    // second direction then compares the field `word`, which has no end.
    const word = schemas({ Word: { anyOf: [string, ref('Word')], description: 'A word.' } });
    const body = (title: object, other: object) => ({ type: 'object', properties: { title, word: other } });
    const before = body({ anyOf: [label, boolean] }, string);
    expect(schemaVerdict(plain, before, word, body(flat, ref('Word')), 'request')).toBe('breaking');
  });

  // Union<i> names Union<i+1> and Union<i+2>. The number of paths to the
  // last union is a Fibonacci number, which is more than 10^12 here.
  const depth = 60;
  const leaves = Array.from({ length: depth }, (_, i) => ({ type: 'string', enum: ['v' + i] }));
  const shared = schemas(
    Object.fromEntries(
      leaves.map((leaf, i) => [
        'Union' + i,
        { anyOf: [leaf, ...[i + 1, i + 2].filter((next) => next < depth).map((next) => ref('Union' + next))] },
      ]),
    ),
  );

  it('replaces a union that many unions name one time only', () => {
    const before = { anyOf: [ref('Union0'), boolean] };
    const after = { anyOf: [...leaves, boolean] };
    expect(verdicts(shared, before, plain, after)).toEqual(same);
    expect(verdicts(shared, before, plain, { anyOf: [...leaves.slice(1), boolean] })).toEqual(narrower);
  });

  it('lists the members of a deep chain of unions one time', () => {
    // Each union has a union and one leaf. The two chains group the same
    // leaves from the two ends.
    const chain = (order: object[]) => order.slice(1).reduce((inner, leaf) => ({ anyOf: [inner, leaf] }), order[0]);
    const some = leaves.slice(0, 40);
    expect(verdicts(plain, chain(some), plain, chain([...some].reverse()))).toEqual(same);
  });
});

describe('a nested oneOf (#1062)', () => {
  const plain = schemas();

  it('keeps the member when the union sends a source that accepts no value', () => {
    // Each receiver includes a source that accepts no value, and the first
    // one has it. The verdict for a receiving oneOf then changes with the
    // order of its members, before this rule also. Thus these unions keep
    // their verdict for the two orders.
    const named = schemas({ None: { anyOf: [] }, Count: { oneOf: [number] }, Amount: { anyOf: [number] } });
    const before = (empty: object) => ({ oneOf: [ref('Count'), empty] });
    for (const empty of [
      { type: 'object', allOf: [ref('None')] },
      { type: 'object', allOf: [ref('Amount')] },
    ]) {
      expect(schemaVerdict(named, before(empty), named, { oneOf: [empty, number] }, 'request')).toBe('breaking');
      expect(schemaVerdict(named, before(empty), named, { oneOf: [number, empty] }, 'request')).toBe('breaking');
    }
    // A closed object that requires a name it does not declare, as a member of the nested union.
    const closed = { allOf: [{ additionalProperties: false }, { type: 'object', required: ['kind'] }] };
    // The same object when another member of its allOf declares the name:
    // the closed member does not see that declaration.
    const apart = {
      allOf: [{ additionalProperties: false }, { type: 'object', required: ['kind'], properties: { kind: {} } }],
    };
    const any = schemas({ Any: { oneOf: [{}] } });
    const open = { additionalProperties: false, allOf: [ref('Any')] };
    for (const none of [closed, apart]) {
      const nested = { oneOf: [{ oneOf: [none] }] };
      expect(schemaVerdict(any, { oneOf: [open, {}] }, any, nested, 'response')).toBe('breaking');
      expect(schemaVerdict(any, { oneOf: [{}, open] }, any, nested, 'response')).toBe('breaking');
    }
    // The same object beside a member that has a receiver.
    const mixed = { oneOf: [{ oneOf: [closed, number] }] };
    const typed = { type: 'object', ...open };
    const free = { type: 'object' };
    expect(schemaVerdict(any, { oneOf: [typed, free, number] }, any, mixed, 'response')).toBe('breaking');
    expect(schemaVerdict(any, { oneOf: [free, typed, number] }, any, mixed, 'response')).toBe('breaking');
  });

  it('stays one branch when a value can match two of its members', () => {
    // An integer matches the two members of the nested union.
    expect(
      verdicts(plain, { oneOf: [{ oneOf: [number, integer] }, boolean] }, plain, { oneOf: [number, integer, boolean] }),
    ).toEqual(unproven);
    // A string matches the two members that have no type. The parent then
    // accepts a string through its `string` member, and the flat union does not.
    const untyped = [{ required: ['a'] }, { required: ['b'] }];
    expect(verdicts(plain, { oneOf: [{ oneOf: untyped }, string] }, plain, { oneOf: [...untyped, string] })).toEqual(
      unproven,
    );
  });

  it('stays one branch for a receiving anyOf when a value can match two of its members', () => {
    // An object that has `a` and `b` matches the two members of the nested union.
    const keyed = (key: string) => ({ type: 'object', required: [key] });
    const before = { oneOf: [{ oneOf: [keyed('a'), keyed('b')] }, string] };
    expect(verdicts(plain, before, plain, { anyOf: [keyed('a'), keyed('b'), string] })).toEqual(unproven);
  });

  it('stays breaking when a member shares a value with a member of its parent', () => {
    const before = { oneOf: [{ oneOf: [string, integer] }, number] };
    expect(verdicts(plain, before, plain, { oneOf: [string, integer, number] })).toEqual(unproven);
  });

  it('stays one branch when it names itself', () => {
    const cycle = schemas({ Label: { oneOf: [string, integer, ref('Label')] } });
    expect(verdicts(cycle, { oneOf: [ref('Label'), boolean] }, plain, { oneOf: [string, integer, boolean] })).toEqual(
      unproven,
    );
  });
});

async function load(doc: Doc) {
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

/** The documents of the issue: a request and a response that use `Note`. */
function notes(openapi: string, title: object, components: object = {}, fields: object = {}) {
  const Note = { type: 'object', required: ['title'], properties: { title, ...fields } };
  const content = { 'application/json': { schema: ref('Note') } };
  return load({
    openapi,
    info: { title: 'Notes', version: '1.0.0' },
    paths: {
      '/notes': {
        post: {
          operationId: 'createNote',
          requestBody: { required: true, content },
          responses: { 204: { description: 'Created.' } },
        },
      },
      '/notes/{noteId}': {
        get: {
          operationId: 'getNote',
          parameters: [{ name: 'noteId', in: 'path', required: true, schema: string }],
          responses: { 200: { description: 'A note.', content } },
        },
      },
    },
    components: { schemas: { Note, ...components } },
  });
}

/** One schema in two query parameters, in two headers, and in the bodies of a webhook or a callback. */
function sites(openapi: string, schema: object, components: object = {}) {
  const content = { 'application/json': { schema } };
  const inbound = {
    post: { requestBody: { content }, responses: { 200: { description: 'Received.', content } } },
  };
  const get = {
    operationId: 'listNotes',
    parameters: [
      { name: 'filter', in: 'query', content },
      { name: 'label', in: 'query', schema },
      { name: 'X-Label', in: 'header', schema },
    ],
    responses: { 200: { description: 'The notes.', headers: { 'X-Kind': { schema } } } },
    ...(openapi === '3.0.3' && { callbacks: { onNote: { '{$request.query.url}': inbound } } }),
  };
  return load({
    openapi,
    info: { title: 'Notes', version: '1.0.0' },
    paths: { '/notes': { get } },
    ...(openapi !== '3.0.3' && { webhooks: { noteCreated: inbound } }),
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

describe.each(['3.0.3', '3.1.0'])('oagen diff of a nested union (OpenAPI %s, #1062)', (openapi) => {
  it.each(keywords)('reports no change when a %s component moves into the union that names it', async (keyword) => {
    const label = { [keyword]: [string, integer] };
    const flat = await notes(openapi, { [keyword]: [string, integer, boolean] });
    for (const nested of [
      await notes(openapi, { [keyword]: [ref('Label'), boolean] }, { Label: label }),
      await notes(openapi, { [keyword]: [label, boolean] }),
      await notes(
        openapi,
        { [keyword]: [ref('Outer'), boolean] },
        { Outer: { [keyword]: [ref('Label')] }, Label: label },
      ),
    ]) {
      expect(diffWire(nested, flat, true).changes).toEqual([]);
      expect(diffWire(flat, nested, true).changes).toEqual([]);
    }
  });

  it.each(keywords)('reports no change for a nested %s in a JSON parameter and an inbound body', async (keyword) => {
    const label = { [keyword]: [string, integer] };
    const flat = await sites(openapi, { [keyword]: [string, integer, boolean] });
    for (const nested of [
      await sites(openapi, { [keyword]: [ref('Label'), boolean] }, { Label: label }),
      await sites(openapi, { [keyword]: [label, boolean] }),
    ]) {
      // The query parameter with `schema` and the two headers are text.
      // They keep their entries, as before this rule.
      for (const report of [diffWire(nested, flat, true), diffWire(flat, nested, true)]) {
        const changed = report.changes.map((change) => ('parameter' in change && change.parameter) || change.kind);
        expect(new Set(changed)).toEqual(new Set(['query:label', 'header:x-label', 'response-header-changed']));
      }
    }
  });

  it.each(keywords)('locates an edit in a nested %s at the edited member', async (keyword) => {
    const title = { [keyword]: [ref('Label'), boolean] };
    const old = await notes(openapi, title, { Label: { [keyword]: [string, integer] } });
    const next = await notes(openapi, title, { Label: { [keyword]: [string, { ...integer, minimum: 0 }] } });
    const newPointer = '/components/schemas/Label/' + keyword + '/1/minimum';
    expect(located(diffWire(old, next, true))).toEqual([
      { kind: 'request-body-changed', classification: 'breaking', keyword: 'minimum', newPointer },
      { kind: 'response-body-changed', classification: 'additive', keyword: 'minimum', newPointer },
    ]);
    expect(located(diffWire(next, old, true))).toEqual([
      { kind: 'request-body-changed', classification: 'additive', keyword: 'minimum', oldPointer: newPointer },
      { kind: 'response-body-changed', classification: 'breaking', keyword: 'minimum', oldPointer: newPointer },
    ]);
  });

  it.each(keywords)('reports only the other edit beside a %s that moves into its parent', async (keyword) => {
    const old = await notes(
      openapi,
      { [keyword]: [ref('Label'), boolean] },
      { Label: { [keyword]: [string, integer] } },
      { body: string },
    );
    const next = await notes(
      openapi,
      { [keyword]: [string, integer, boolean] },
      {},
      { body: { ...string, maxLength: 9 } },
    );
    const newPointer = '/components/schemas/Note/properties/body/maxLength';
    expect(located(diffWire(old, next, true))).toEqual([
      { kind: 'request-body-changed', classification: 'breaking', keyword: 'maxLength', newPointer },
      { kind: 'response-body-changed', classification: 'additive', keyword: 'maxLength', newPointer },
    ]);
  });

  it('classes a new member beside a nested union that moves into its parent as additive for a request', async () => {
    const old = await notes(openapi, { anyOf: [ref('Label'), boolean] }, { Label: { anyOf: [string, integer] } });
    const next = await notes(openapi, { anyOf: [string, integer, boolean, list] });
    const report = diffWire(old, next, true);
    const classes = (kind: string) =>
      new Set(report.changes.filter((change) => change.kind === kind).map((change) => change.classification));
    expect(classes('request-body-changed')).toEqual(new Set(['additive']));
    expect(classes('response-body-changed')).toContain('breaking');
  });
});
