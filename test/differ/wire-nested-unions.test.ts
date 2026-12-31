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

  it('is the same as its own branches, inline or through a reference', () => {
    expect(verdicts(plain, { [keyword]: [label, boolean] }, plain, flat)).toEqual(same);
    expect(verdicts(plain, { [keyword]: [boolean, label] }, plain, flat)).toEqual(same);
    expect(verdicts(schemas({ Label: label }), { [keyword]: [ref('Label'), boolean] }, plain, flat)).toEqual(same);
    expect(verdicts(plain, { [keyword]: [label] }, plain, label)).toEqual(same);
  });

  it('is replaced at each depth', () => {
    const deep = { [keyword]: [string, integer, boolean, list] };
    expect(verdicts(plain, { [keyword]: [{ [keyword]: [label, boolean] }, list] }, plain, deep)).toEqual(same);
    const named = schemas({ Outer: { [keyword]: [ref('Label'), boolean] }, Label: label });
    expect(verdicts(named, { [keyword]: [ref('Outer'), list] }, plain, deep)).toEqual(same);
    expect(
      verdicts(named, { [keyword]: [ref('Outer'), list] }, schemas({ Label: label }), {
        [keyword]: [ref('Label'), boolean, list],
      }),
    ).toEqual(same);
  });

  it('lets two groupings of the same branches agree', () => {
    const first = { [keyword]: [label, boolean] };
    const last = { [keyword]: [string, { [keyword]: [integer, boolean] }] };
    expect(verdicts(plain, first, plain, last)).toEqual(same);
  });

  it('is replaced below a property and below array items', () => {
    const body = (title: object) => ({ type: 'object', properties: { title, tags: { type: 'array', items: title } } });
    expect(verdicts(plain, body({ [keyword]: [label, boolean] }), plain, body(flat))).toEqual(same);
  });

  it('keeps the type split of its own branches', () => {
    const before = { [keyword]: [{ [keyword]: [{ type: ['string', 'integer'] }, list] }, boolean] };
    expect(verdicts(plain, before, plain, { [keyword]: [string, integer, list, boolean] })).toEqual(same);
  });

  it('ignores an annotation beside the nested union', () => {
    const described = { ...label, description: 'A label.', title: 'Label', 'x-internal': true };
    expect(verdicts(plain, { [keyword]: [described, boolean] }, plain, flat)).toEqual(same);
    expect(verdicts(schemas({ Label: described }), { [keyword]: [ref('Label'), boolean] }, plain, flat)).toEqual(same);
  });

  it('keeps a limit written beside the nested union on each branch', () => {
    const limited = { [keyword]: [{ ...label, maxLength: 5 }, boolean] };
    expect(verdicts(plain, limited, plain, flat)).toEqual(wider);
    expect(verdicts(plain, limited, plain, { [keyword]: [{ ...string, maxLength: 5 }, integer, boolean] })).toEqual(
      same,
    );
    const positive = { [keyword]: [{ ...label, minimum: 0 }, boolean] };
    expect(verdicts(plain, positive, plain, flat)).toEqual(wider);
    expect(verdicts(plain, positive, plain, { [keyword]: [string, { ...integer, minimum: 0 }, boolean] })).toEqual(
      same,
    );
  });

  it('reads a limit beside the reference to the nested union in OpenAPI 3.1 only', () => {
    const limited = { [keyword]: [{ ...ref('Label'), maxLength: 5 }, boolean] };
    const short = { [keyword]: [{ ...string, maxLength: 5 }, integer, boolean] };
    const modern = schemas({ Label: label });
    expect(verdicts(modern, limited, plain, short)).toEqual(same);
    expect(verdicts(modern, limited, plain, flat)).toEqual(wider);
    // OpenAPI 3.0 ignores a keyword beside `$ref`.
    const old = schemas({ Label: label }, '3.0.3');
    expect(verdicts(old, limited, old, flat)).toEqual(same);
    expect(verdicts(old, limited, old, short)).toEqual(narrower);
  });

  it('is replaced below a union that has a keyword beside it', () => {
    const named = schemas({ Label: label });
    for (const beside of [{ description: 'The title.' }, { maxLength: 9 }, { default: 'a' }]) {
      const before = { [keyword]: [ref('Label'), boolean], ...beside };
      expect(verdicts(named, before, plain, { ...flat, ...beside })).toEqual(same);
    }
    const old = schemas({ Label: label }, '3.0.3');
    const nullable = { [keyword]: [ref('Label'), boolean], nullable: true };
    expect(verdicts(old, nullable, old, { ...flat, nullable: true })).toEqual(same);
  });

  it('keeps an enum written beside the nested union on each branch', () => {
    const before = { [keyword]: [{ ...label, enum: ['a', 1, true] }, boolean] };
    const after = { [keyword]: [{ ...string, enum: ['a'] }, { ...integer, enum: [1] }, boolean] };
    expect(verdicts(plain, before, plain, after)).toEqual(same);
  });

  it('keeps the member when an unevaluated rule stands beside the nested union', () => {
    // An object with `a` and `b` matches the two branches. The rule beside
    // the union reads the two, so the object passes. The object does not
    // pass a branch that has the rule for itself.
    const first = { type: 'object', required: ['a'], properties: { a: string } };
    const second = { type: 'object', properties: { b: string } };
    const closed = (schema: object) => ({ ...schema, unevaluatedProperties: false });
    const split = { [keyword]: [closed(first), closed(second), string] };
    const beside = { [keyword]: [{ [keyword]: [first, second], unevaluatedProperties: false }, string] };
    expect(verdicts(plain, beside, plain, split)).toEqual(narrower);
    // With the rule beside the parent, the comparison shows no direction, as before.
    const above = { [keyword]: [{ [keyword]: [first, second] }, string], unevaluatedProperties: false };
    expect(verdicts(plain, above, plain, split)).toEqual(unproven);
  });

  it('keeps the null of a nullable flag beside the nested union', () => {
    const old = schemas({}, '3.0.3');
    const before = { [keyword]: [{ ...label, nullable: true }, boolean] };
    expect(verdicts(old, before, old, flat)).toEqual(narrower);
    expect(verdicts(old, before, old, { ...flat, nullable: true })).toEqual(same);
    expect(verdicts(old, before, plain, { [keyword]: [string, integer, boolean, nil] })).toEqual(same);
    expect(
      verdicts(plain, { [keyword]: [{ [keyword]: [string, nil] }, boolean] }, plain, {
        [keyword]: [string, nil, boolean],
      }),
    ).toEqual(same);
  });

  it('still reports an edit of a branch, a lost branch and a new branch', () => {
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

  it('is replaced when its branches are object components', () => {
    const components = { Cat: pet('cat'), Lion: pet('lion'), Dog: pet('dog') };
    const felines = { [keyword]: [ref('Cat'), ref('Lion')] };
    const nested = schemas({ ...components, Felines: felines });
    const before = { [keyword]: [ref('Felines'), ref('Dog')] };
    const after = { [keyword]: [ref('Cat'), ref('Lion'), ref('Dog')] };
    expect(verdicts(nested, before, schemas(components), after)).toEqual(same);
    // The other document has no component with these names.
    expect(verdicts(nested, before, plain, { [keyword]: [pet('cat'), pet('lion'), pet('dog')] })).toEqual(same);
    const named = schemas({ ...components, Lion: { ...pet('lion'), required: ['kind', 'name'] } });
    expect(verdicts(nested, before, named, after)).toEqual(narrower);
    // The branches of a nested union with a discriminator keep their tags.
    const tagged = schemas({ ...components, Felines: { ...felines, discriminator: { propertyName: 'kind' } } });
    expect(verdicts(tagged, before, schemas(components), after)).toEqual(same);
  });

  it('keeps the member whole when the two unions dispatch', () => {
    const components = { Cat: pet('cat'), Lion: pet('lion'), Dog: pet('dog') };
    const discriminator = { propertyName: 'kind' };
    const nested = schemas({ ...components, Felines: { [keyword]: [ref('Cat'), ref('Lion')] } });
    const before = { [keyword]: [ref('Felines'), ref('Dog')], discriminator };
    const after = { [keyword]: [ref('Cat'), ref('Lion'), ref('Dog')], discriminator };
    expect(verdicts(nested, before, schemas(components), after)).toEqual(unproven);
    // The tag `Felines` has no receiver, also when the nested union has tags of its own.
    const tagged = schemas({ ...components, Felines: { [keyword]: [ref('Cat'), ref('Lion')], discriminator } });
    expect(verdicts(tagged, before, schemas(components), after)).toEqual(unproven);
    // A null branch of the tagged member does not go to a null branch that has no tag.
    const maybe = schemas({ ...components, Maybe: { [keyword]: [ref('Cat'), nil] } });
    const optional = { [keyword]: [ref('Maybe'), ref('Dog')], discriminator };
    expect(
      verdicts(maybe, optional, schemas(components), { [keyword]: [ref('Cat'), ref('Dog'), nil], discriminator }),
    ).toEqual(unproven);
  });

  it(`keeps a nested ${other} as one branch`, () => {
    const mixed = { [other]: [string, integer] };
    expect(verdicts(plain, { [keyword]: [mixed, boolean] }, plain, flat)).toEqual(narrower);
    expect(verdicts(schemas({ Label: mixed }), { [keyword]: [ref('Label'), boolean] }, plain, flat)).toEqual(narrower);
  });

  it('keeps a branch that has the two union keywords as one branch', () => {
    const both = { anyOf: [string, integer], oneOf: [string, integer] };
    expect(verdicts(plain, { [keyword]: [both, boolean] }, plain, flat)).toEqual(narrower);
  });

  it('keeps the comparison of a member as one declaration', () => {
    // An open enum is one declaration: its string branch alone has no receiver.
    const closed = { ...string, enum: ['a', 'b'] };
    const open = { anyOf: [closed, string] };
    expect(verdicts(plain, { [keyword]: [open, integer] }, plain, { [keyword]: [closed, integer] })).toEqual(same);
    // An unchanged oneOf is the same union, also when its branches share values.
    const shared = { [keyword]: [{ [keyword]: [number, integer] }, boolean] };
    expect(verdicts(plain, shared, plain, structuredClone(shared))).toEqual(same);
  });

  it('gives the same result for a JSON parameter', () => {
    const before = { [keyword]: [{ [keyword]: [pet('cat'), pet('lion')] }, pet('dog')] };
    const after = { [keyword]: [pet('cat'), pet('lion'), pet('dog')] };
    expect(verdicts(plain, before, plain, after, { content: true })).toEqual(same);
  });
});

describe('a nested anyOf (#1062)', () => {
  const label = { anyOf: [string, integer] };
  const flat = { anyOf: [string, integer, boolean] };
  const plain = schemas();

  it('is replaced when its branches share values', () => {
    expect(verdicts(plain, { anyOf: [label, number] }, plain, { anyOf: [string, integer, number] })).toEqual(same);
    const untyped = [{ required: ['a'] }, { required: ['b'] }];
    expect(verdicts(plain, { anyOf: [{ anyOf: untyped }, string] }, plain, { anyOf: [...untyped, string] })).toEqual(
      same,
    );
  });

  it('keeps the member when a rule for unevaluated items stands beside the nested union', () => {
    // The array `['a', 1]` matches the two branches, which read one item each.
    const texts = { type: 'array', contains: string };
    const counts = { type: 'array', contains: integer };
    const closed = (schema: object) => ({ ...schema, unevaluatedItems: false });
    const before = { anyOf: [{ anyOf: [texts, counts], unevaluatedItems: false }, string] };
    expect(verdicts(plain, before, plain, { anyOf: [closed(texts), closed(counts), string] })).toEqual(narrower);
  });

  it('is replaced in a parameter that has no content', () => {
    expect(verdicts(plain, { anyOf: [label, boolean] }, plain, flat, true)).toEqual(same);
  });

  it('keeps the tag of a member on each of its branches', () => {
    const open = (field: string) => ({
      type: 'object',
      required: ['kind', field],
      properties: { kind: string, [field]: string },
    });
    const components = { Cat: open('meow'), Lion: open('roar'), Dog: open('bark') };
    const named = schemas({ ...components, Felines: { anyOf: [ref('Cat'), ref('Lion')] } });
    const before = { anyOf: [ref('Felines'), ref('Dog')], discriminator: { propertyName: 'kind' } };
    const pinned = (name: keyof typeof components, kind: string) => ({
      allOf: [components[name], { properties: { kind: { const: kind } } }],
    });
    // The member `Felines` sends its branches with the tag `Felines` only.
    const after = { anyOf: [pinned('Cat', 'Felines'), pinned('Lion', 'Felines'), pinned('Dog', 'Dog')] };
    expect(verdicts(named, before, plain, after)).toEqual(same);
    expect(verdicts(named, before, plain, { anyOf: Object.values(components) })).toEqual(wider);
  });

  it('replaces a union that two members name one time', () => {
    const named = schemas({ Label: { ...label, description: 'A label.' } });
    const before = { anyOf: [ref('Label'), { anyOf: [ref('Label'), boolean] }] };
    expect(verdicts(named, before, plain, flat)).toEqual(same);
  });

  it('keeps the member when a union names itself', () => {
    // The comparison takes each source for a branch of such a union, and
    // below a rule it does not end. These are the verdicts without the
    // replacement.
    const cycle = schemas({ Label: { anyOf: [string, integer, ref('Label')] } });
    expect(verdicts(cycle, { anyOf: [ref('Label'), boolean] }, plain, flat)).toEqual(narrower);
    const mutual = schemas({ Text: { anyOf: [string, ref('Count')] }, Count: { anyOf: [integer, ref('Text')] } });
    expect(verdicts(mutual, { anyOf: [ref('Text'), boolean] }, plain, flat)).toEqual(narrower);
    // A rule stands over the union that names itself.
    const word = schemas({ Word: { anyOf: [{ const: 'cat' }, ref('Word')] } });
    const before = { anyOf: [{ anyOf: [integer, ref('Word')], maxLength: 9 }, boolean] };
    const after = { anyOf: [integer, { const: 'cat', maxLength: 9 }, boolean] };
    expect(schemaVerdict(word, before, plain, after, 'request')).toBe('breaking');
    expect(schemaVerdict(plain, after, word, before, 'response')).toBe('breaking');
    // The receiver has the union that names itself.
    const text = schemas({ Text: { oneOf: [string, ref('Text')], description: 'A text.' } });
    const sent = { anyOf: [{ anyOf: [string, integer] }] };
    expect(schemaVerdict(plain, sent, text, { anyOf: [string, ref('Text')] }, 'request')).toBe('breaking');
  });

  // Union<i> names Union<i+1> and Union<i+2>. The number of paths to the
  // last union is a Fibonacci number, which is more than 10^12 here.
  const depth = 60;
  const leaves = Array.from({ length: depth }, (_, i) => ({ type: 'string', enum: ['v' + i] }));
  const shared = (beside: object = {}) =>
    schemas(
      Object.fromEntries(
        leaves.map((leaf, i) => [
          'Union' + i,
          {
            anyOf: [leaf, ...[i + 1, i + 2].filter((next) => next < depth).map((next) => ref('Union' + next))],
            ...beside,
          },
        ]),
      ),
    );

  it('replaces a union that many unions name one time only', () => {
    const before = { anyOf: [ref('Union0'), boolean] };
    expect(verdicts(shared(), before, plain, { anyOf: [...leaves, boolean] })).toEqual(same);
    expect(verdicts(shared(), before, plain, { anyOf: [...leaves.slice(1), boolean] })).toEqual(narrower);
  });

  it('keeps the second use of a union below a rule, on each path to it', () => {
    // A keyword beside each union gives a new declaration of Union<i+2> on
    // each path. The second declaration keeps its member.
    const before = { anyOf: [ref('Union0'), boolean] };
    const after = { anyOf: [...leaves, boolean] };
    expect(schemaVerdict(shared({ description: 'A union.' }), before, plain, after, 'request')).toBe('breaking');
    expect(schemaVerdict(shared({ maxLength: 9 }), before, plain, after, 'request')).toBe('breaking');
  });

  it('does not take the branches of one use for a second use that has other rules', () => {
    const named = schemas({ Label: label });
    const short = { allOf: [ref('Label'), { maxLength: 5 }] };
    const limited = { anyOf: [{ ...string, maxLength: 5 }, integer] };
    // The second member sends a long string. The limited union does not accept it.
    expect(verdicts(named, { anyOf: [short, ref('Label')] }, plain, limited)).toEqual(narrower);
    expect(verdicts(named, { anyOf: [ref('Label'), short] }, plain, limited)).toEqual(narrower);
  });
});

describe('a nested oneOf (#1062)', () => {
  const plain = schemas();

  it('stays one branch when a value can match two of its branches', () => {
    // An integer matches the two branches of the nested union.
    expect(
      verdicts(plain, { oneOf: [{ oneOf: [number, integer] }, boolean] }, plain, { oneOf: [number, integer, boolean] }),
    ).toEqual(unproven);
    // A string matches the two branches that have no type. The parent then
    // accepts a string through its `string` branch, and the flat union does not.
    const untyped = [{ required: ['a'] }, { required: ['b'] }];
    expect(verdicts(plain, { oneOf: [{ oneOf: untyped }, string] }, plain, { oneOf: [...untyped, string] })).toEqual(
      unproven,
    );
  });

  it('stays one branch for a receiving anyOf when a value can match two of its branches', () => {
    // An object that has `a` and `b` matches the two branches of the nested union.
    const keyed = (key: string) => ({ type: 'object', required: [key] });
    const before = { oneOf: [{ oneOf: [keyed('a'), keyed('b')] }, string] };
    expect(verdicts(plain, before, plain, { anyOf: [keyed('a'), keyed('b'), string] })).toEqual(unproven);
  });

  it('stays breaking when a branch shares a value with a branch of its parent', () => {
    const before = { oneOf: [{ oneOf: [string, integer] }, number] };
    expect(verdicts(plain, before, plain, { oneOf: [string, integer, number] })).toEqual(unproven);
  });

  it('stays one branch in a parameter that has no content, where spellings overlap', () => {
    // The text `1` is a string and an integer in a URL.
    const before = { oneOf: [{ oneOf: [string, integer] }, boolean] };
    expect(verdicts(plain, before, plain, { oneOf: [string, integer, boolean] }, true)).toEqual(unproven);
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

  it('reports no change for a nested anyOf in a parameter, a header and an inbound body', async () => {
    const label = { anyOf: [string, integer] };
    const flat = await sites(openapi, { anyOf: [string, integer, boolean] });
    for (const nested of [
      await sites(openapi, { anyOf: [ref('Label'), boolean] }, { Label: label }),
      await sites(openapi, { anyOf: [label, boolean] }),
    ]) {
      expect(diffWire(nested, flat, true).changes).toEqual([]);
      expect(diffWire(flat, nested, true).changes).toEqual([]);
    }
  });

  it('reports no change for a nested oneOf in a JSON parameter and an inbound body', async () => {
    const label = { oneOf: [string, integer] };
    const flat = await sites(openapi, { oneOf: [string, integer, boolean] });
    const nested = await sites(openapi, { oneOf: [ref('Label'), boolean] }, { Label: label });
    // The text `1` is a string and an integer in a URL and in a header. Thus
    // the query parameter with `schema` and the two headers keep their entries.
    for (const report of [diffWire(nested, flat, true), diffWire(flat, nested, true)]) {
      const changed = report.changes.map((change) => ('parameter' in change && change.parameter) || change.kind);
      expect(new Set(changed)).toEqual(new Set(['query:label', 'header:x-label', 'response-header-changed']));
    }
  });

  it.each(keywords)('locates an edit in a nested %s at the edited branch', async (keyword) => {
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

  it.each(keywords)('locates a limit that the flat %s loses at the nested union', async (keyword) => {
    const old = await notes(openapi, { [keyword]: [{ [keyword]: [string, integer], maxLength: 5 }, boolean] });
    const next = await notes(openapi, { [keyword]: [string, integer, boolean] });
    const oldPointer = '/components/schemas/Note/properties/title/' + keyword + '/0/maxLength';
    expect(located(diffWire(old, next, true))).toEqual([
      { kind: 'request-body-changed', classification: 'additive', keyword: 'maxLength', oldPointer },
      { kind: 'response-body-changed', classification: 'breaking', keyword: 'maxLength', oldPointer },
    ]);
  });

  it('classes a new branch beside a nested union that moves into its parent as additive for a request', async () => {
    const old = await notes(openapi, { anyOf: [ref('Label'), boolean] }, { Label: { anyOf: [string, integer] } });
    const next = await notes(openapi, { anyOf: [string, integer, boolean, list] });
    const report = diffWire(old, next, true);
    const classes = (kind: string) =>
      new Set(report.changes.filter((change) => change.kind === kind).map((change) => change.classification));
    expect(classes('request-body-changed')).toEqual(new Set(['additive']));
    expect(classes('response-body-changed')).toContain('breaking');
  });
});
