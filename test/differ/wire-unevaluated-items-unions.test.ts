import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffWire, type WireSpec } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Site = 'request' | 'response' | 'query' | 'header' | 'webhook';
type Verdict = 'breaking' | 'additive' | 'none';

const string = { type: 'string' };
const integer = { type: 'integer' };
const array = { type: 'array' };
const strings = { items: string, minItems: 1 };
const integers = { items: integer, minItems: 1 };
const empty = { maxItems: 0 };
const one = { maxItems: 1 };
const head = { prefixItems: [string], minItems: 1 };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const components = {
  Strings: strings,
  Empty: empty,
  One: one,
  Filled: { oneOf: [strings, empty] },
  Named: { anyOf: [{ minItems: 0 }, { title: 'Tags' }] },
};

// The two unions of workos/oagen#1067 (4). A value passes one member of the
// first union: a list of strings, or the empty list. The second union
// accepts each value.
const first = [strings, empty];
const second = [{ minItems: 0 }, { title: 'Tags' }];
const closed = (schema: object) => ({ ...schema, unevaluatedItems: false });

const DONE = { description: 'OK' };
const json = (schema: unknown) => ({ 'application/json': { schema } });

/** The document with `tags` at one site, and its IR. */
async function read(tags: unknown, site: Site, openapi = '3.1.0'): Promise<WireSpec> {
  const Pet = { type: 'object', required: ['name'], properties: { name: string, tags } };
  const body = json(ref('Pet'));
  const paths: Record<string, unknown> = {};
  let webhooks: Record<string, unknown> | undefined;
  if (site === 'request' || site === 'response') {
    paths['/pets'] = {
      post: {
        operationId: 'createPet',
        ...(site === 'request' && { requestBody: { required: true, content: body } }),
        responses: { 200: { ...DONE, ...(site === 'response' && { content: body }) } },
      },
    };
  } else if (site === 'query') {
    const parameters = [{ name: 'tags', in: 'query', content: json(tags) }];
    paths['/pets'] = { get: { operationId: 'listPets', parameters, responses: { 200: DONE } } };
  } else if (site === 'header') {
    const headers = { 'X-Tags': { content: json(tags) } };
    paths['/pets'] = { get: { operationId: 'listPets', responses: { 200: { ...DONE, headers } } } };
  } else {
    webhooks = {
      petTagged: { post: { operationId: 'petTagged', requestBody: { content: body }, responses: { 200: DONE } } },
    };
  }
  // A document from a file is a tree: no two places hold the same object.
  const doc = JSON.parse(
    JSON.stringify({
      openapi,
      info: { title: 'Pets', version: '1' },
      paths,
      ...(webhooks && { webhooks }),
      components: { schemas: { Pet, ...components } },
    }),
  );
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

function verdict({ breaking, additive }: { breaking: number; additive: number }): Verdict {
  return breaking ? 'breaking' : additive ? 'additive' : 'none';
}

/** The verdict of the HTTP report for the edit and for its reverse. */
async function http(before: unknown, after: unknown, site: Site = 'request', openapi?: string): Promise<Verdict[]> {
  const old = await read(before, site, openapi);
  const next = await read(after, site, openapi);
  return [verdict(diffWire(old, next).summary), verdict(diffWire(next, old).summary)];
}

// The client writes a request and a query parameter. The server writes a
// response, a response header and a webhook payload.
const clientWrites = (site: Site) => site === 'request' || site === 'query';
/** A new rule rejects a value of the client, and its removal lets the server send more. */
const counted = (site: Site): Verdict[] => (clientWrites(site) ? ['breaking', 'additive'] : ['additive', 'breaking']);
const sites: Site[] = ['request', 'response', 'query', 'header', 'webhook'];

describe('an unevaluatedItems rule beside two unions (#1067)', () => {
  // In each array the selected branches leave no position: `items`
  // evaluates each item, and no item can stand after `maxItems: 0`.
  const covered: [string, object][] = [
    ['a oneOf beside an anyOf', { ...array, oneOf: first, anyOf: second }],
    ['two unions in allOf members', { ...array, allOf: [{ oneOf: first }, { anyOf: second }] }],
    ['two unions in allOf members, the anyOf first', { ...array, allOf: [{ anyOf: second }, { oneOf: first }] }],
    ['a union beside the rule and a union in an allOf member', { ...array, oneOf: first, allOf: [{ anyOf: second }] }],
    ['items in each oneOf branch', { ...array, oneOf: [strings, integers], anyOf: second }],
    ['three unions', { ...array, oneOf: first, anyOf: second, allOf: [{ anyOf: [one, { items: string }] }] }],
    ['two oneOf lists', { ...array, allOf: [{ oneOf: first }, { oneOf: [{ minItems: 0 }] }] }],
    ['two anyOf lists', { ...array, allOf: [{ anyOf: first }, { anyOf: second }] }],
    ['branches that are references', { ...array, oneOf: [ref('Strings'), ref('Empty')], anyOf: second }],
    ['two references to one union each', { ...array, allOf: [ref('Filled'), ref('Named')] }],
    ['a reference beside the second union', { ...array, $ref: '#/components/schemas/Filled', anyOf: second }],
    ['a union in a branch', { ...array, oneOf: [{ anyOf: [strings, integers] }, empty], anyOf: second }],
    ['a prefix in one union and its limit in the other', { ...array, oneOf: [head, empty], anyOf: [one, empty] }],
    ['an array that the branches type', { oneOf: first.map((branch) => ({ ...array, ...branch })), anyOf: second }],
    ['an array with no type', { oneOf: first, anyOf: second }],
    ['an array or null', { type: ['array', 'null'], oneOf: first, anyOf: second }],
  ];

  it.each(covered)('reports no change for %s', async (_name, tags) => {
    for (const site of ['request', 'response'] as const) {
      expect(await http(tags, closed(tags), site)).toEqual(['none', 'none']);
    }
  });

  it('gives the answer of `oagen diff --sdk` for the arrays of the issue', async () => {
    for (const tags of covered.slice(0, 2).map(([, schema]) => schema)) {
      for (const site of ['request', 'response'] as const) {
        const old = await read(tags, site);
        const next = await read(closed(tags), site);
        expect(diffSpecs(old.spec, next.spec).changes).toEqual([]);
        expect(diffWire(old, next).changes).toEqual([]);
        expect(diffWire(next, old).changes).toEqual([]);
      }
    }
  });

  it.each(sites)('reports no change at a site of kind %s', async (site) => {
    const tags = { ...array, oneOf: first, anyOf: second };
    expect(await http(tags, closed(tags), site)).toEqual(['none', 'none']);
  });

  it('reads a schema in the rule as it reads `false`', async () => {
    const tags = { ...array, oneOf: first, anyOf: second };
    expect(await http(tags, { ...tags, unevaluatedItems: integer })).toEqual(['none', 'none']);
    const open = { ...array, oneOf: [strings, one], anyOf: second };
    expect(await http(open, { ...open, unevaluatedItems: integer })).toEqual(['breaking', 'additive']);
  });

  it('reads the union beside a rule that is in an allOf member', async () => {
    const tags = { ...array, allOf: [{ oneOf: first }, { anyOf: second }] };
    const inside = { ...array, allOf: [{ oneOf: first, unevaluatedItems: false }, { anyOf: second }] };
    expect(await http(tags, inside)).toEqual(['none', 'none']);
    expect(await http(closed(tags), inside)).toEqual(['none', 'none']);
  });

  // A selected branch leaves a position, so the rule rejects an item there.
  const open: [string, object][] = [
    ['a branch with a limit and no items', { ...array, oneOf: [strings, one], anyOf: second }],
    ['no branch with items', { ...array, anyOf: [{ maxItems: 3 }, { title: 'Tags' }], oneOf: [{ minItems: 0 }] }],
    [
      'a union in a branch that leaves a position',
      { ...array, oneOf: [{ anyOf: [strings, one] }, empty], anyOf: second },
    ],
    ['a prefix that is shorter than the limit', { ...array, oneOf: [head, empty], anyOf: [{ maxItems: 2 }, empty] }],
  ];

  it.each(open)('keeps the rule for %s', async (_name, tags) => {
    for (const site of sites) expect(await http(tags, closed(tags), site)).toEqual(counted(site));
  });

  it('keeps a rule that is alone in an allOf member', async () => {
    // A rule cannot read a union in a sibling of its own member.
    const tags = { ...array, oneOf: first, anyOf: second };
    const alone = { ...tags, allOf: [{ unevaluatedItems: false }] };
    expect(await http(tags, alone)).toEqual(['breaking', 'additive']);
    expect(await http(tags, alone, 'response')).toEqual(['additive', 'breaking']);
  });
});

describe('an edit under an unevaluatedItems rule beside two unions (#1067)', () => {
  // Before this rule, one union alone passed for the sender: the rule read
  // no branch of the other union there, and only `[]` was left to send.
  const retyped: [string, object, object][] = [
    [
      'two anyOf lists',
      { ...array, allOf: [{ anyOf: first }, { anyOf: second }] },
      { ...array, allOf: [{ anyOf: [integers, empty] }, { anyOf: second }] },
    ],
    [
      'a oneOf beside an anyOf',
      { ...array, oneOf: first, anyOf: second },
      { ...array, oneOf: [integers, empty], anyOf: second },
    ],
    [
      'an anyOf beside a oneOf with one member',
      { ...array, anyOf: first, oneOf: [{ minItems: 0 }] },
      { ...array, anyOf: [integers, empty], oneOf: [{ minItems: 0 }] },
    ],
  ];

  it.each(retyped)('reports a new item type as breaking in %s', async (_name, before, after) => {
    for (const site of sites) expect(await http(closed(before), closed(after), site)).toEqual(['breaking', 'breaking']);
  });

  it('reports a list of integers that becomes a list of strings', async () => {
    const tags = closed({ ...array, oneOf: first, anyOf: second });
    for (const site of ['request', 'response'] as const) {
      expect(await http({ ...array, items: integer }, tags, site)).toEqual(['breaking', 'breaking']);
    }
  });

  it('reports a narrower union beside the rule', async () => {
    const wide = closed({ ...array, oneOf: first, anyOf: [{ maxItems: 3 }] });
    const narrow = closed({ ...array, oneOf: first, anyOf: [{ maxItems: 2 }] });
    expect(await http(wide, narrow)).toEqual(['breaking', 'additive']);
    expect(await http(wide, narrow, 'response')).toEqual(['additive', 'breaking']);
  });

  it('reports a rule that moves to its own allOf member', async () => {
    const members = [{ oneOf: first }, { anyOf: second }];
    const alone = { ...array, allOf: [...members, { unevaluatedItems: false }] };
    expect(await http(closed({ ...array, allOf: members }), alone)).toEqual(['breaking', 'additive']);
  });

  // The two documents hold the same unions. Each union meets itself.
  const rewritten: [string, object, object][] = [
    [
      'allOf members in another order',
      { ...array, allOf: [{ oneOf: first }, { anyOf: second }] },
      { ...array, allOf: [{ anyOf: second }, { oneOf: first }] },
    ],
    [
      'two oneOf lists in another order',
      { ...array, allOf: [{ oneOf: first }, { oneOf: [{ minItems: 0 }, { minItems: 1, maxItems: 0 }] }] },
      { ...array, allOf: [{ oneOf: [{ minItems: 0 }, { minItems: 1, maxItems: 0 }] }, { oneOf: first }] },
    ],
    [
      'two anyOf lists in another order',
      { ...array, allOf: [{ anyOf: first }, { anyOf: second }] },
      { ...array, allOf: [{ anyOf: second }, { anyOf: first }] },
    ],
    [
      'unions that move into allOf members',
      { ...array, oneOf: first, anyOf: second },
      { ...array, allOf: [{ oneOf: first }, { anyOf: second }] },
    ],
  ];

  it.each(rewritten)('reports no change for %s', async (_name, before, after) => {
    expect(await http(closed(before), closed(after))).toEqual(['none', 'none']);
  });

  it('reports no change for a second union that comes with the rule, or that goes', async () => {
    const single = { ...array, oneOf: first };
    const both = closed({ ...array, oneOf: first, anyOf: second });
    expect(await http(single, both)).toEqual(['none', 'none']);
    expect(await http(closed(single), both)).toEqual(['none', 'none']);
  });

  it('reports no change for a wider union that the other union keeps void', async () => {
    const before = closed({ ...array, oneOf: first, anyOf: [{ maxItems: 2 }, { title: 'Tags' }] });
    const after = closed({ ...array, oneOf: first, anyOf: [{ maxItems: 3 }, { title: 'Tags' }] });
    expect(await http(before, after)).toEqual(['none', 'none']);
  });
});

describe('a schema that the comparison by combination does not take (#1067)', () => {
  // Lists of integers with 128 combinations, and lists of strings with 4.
  const many = closed({
    ...array,
    allOf: [
      { anyOf: [integers, empty] },
      { anyOf: [strings, { minItems: 0 }] },
      ...Array.from({ length: 5 }, () => ({ anyOf: [{ items: true }, { minItems: 9 }] })),
    ],
  });
  const few = closed({ ...array, allOf: [{ anyOf: first }, { anyOf: second }] });

  it('reports a lost value when one of the two schemas is above 64 combinations', async () => {
    // One group for each union of `many` sends lists of strings only.
    expect((await http(many, few))[0]).toBe('breaking');
    expect((await http(few, many, 'response'))[0]).toBe('breaking');
  });

  it('reports a lost value when a branch is above 64 combinations', async () => {
    // The two unions stand in one branch: 9 members and 8 members.
    const wide = (members: object[], count: number) => [
      ...members,
      ...Array.from({ length: count - members.length }, () => false),
    ];
    const inner = { allOf: [{ anyOf: wide([integers, empty], 9) }, { anyOf: wide([strings, { minItems: 0 }], 8) }] };
    const before = closed({ ...array, oneOf: [inner] });
    expect((await http(before, few))[0]).toBe('breaking');
    expect((await http(few, before, 'response'))[0]).toBe('breaking');
  });

  it('counts a union with no member as one combination', async () => {
    const sizes = Array.from({ length: 150 }, (_, size) => ({ minItems: size, maxItems: size }));
    const tags = closed({ ...array, anyOf: [], allOf: [{ oneOf: sizes }, { oneOf: sizes }] });
    const started = performance.now();
    expect(await http(tags, { ...tags, description: 'The tags of the pet.' })).toEqual(['none', 'none']);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  // An object passes the two members of the `oneOf`, so the new schema
  // refuses it. The members of the second union are no proof against that.
  const objects: [string, object][] = [
    ['an object schema', { type: 'object' }],
    ['a schema for arrays and objects', { type: ['array', 'object'] }],
  ];

  it.each(objects)('reports a lost object for anyOf changed to oneOf in %s', async (_name, typed) => {
    const members = [{ properties: { x: string } }, { title: 'A' }];
    const rest = { ...typed, unevaluatedProperties: false, allOf: [{ anyOf: [{ required: ['x'] }] }] };
    expect(await http(closed({ ...rest, anyOf: members }), closed({ ...rest, oneOf: members }))).toEqual([
      'breaking',
      'additive',
    ]);
  });

  it('reports a value that passes two members of a sending anyOf', async () => {
    // `["a", 1]` passes the two members: the prefix evaluates the first item,
    // and `contains` evaluates the second. The comparison gives the rule one
    // member of an `anyOf`, so this sender is not compared by combination.
    const before = closed({ ...array, anyOf: [{ prefixItems: [string] }, { contains: integer }] });
    const after = closed({
      ...array,
      anyOf: [{ prefixItems: [string], maxItems: 1 }, { items: integer }],
      oneOf: [{ minItems: 0 }],
    });
    expect((await http(before, after))[0]).toBe('breaking');
    expect((await http(after, before, 'response'))[0]).toBe('breaking');
  });

  it('ignores a keyword beside a reference in an OpenAPI 3.0 document', async () => {
    // `One` is `{ maxItems: 1 }`. OpenAPI 3.0 ignores the `items` beside the
    // reference. Thus no keyword evaluates an item, and the rule rejects it.
    const branch = { $ref: '#/components/schemas/One', items: string };
    const before = { ...array, maxItems: 1 };
    for (const after of [closed({ ...array, oneOf: [branch] }), closed({ ...array, oneOf: [branch], anyOf: second })]) {
      expect(await http(before, after, 'request', '3.0.3')).toEqual(['breaking', 'additive']);
      // In OpenAPI 3.1 that `items` evaluates each item, and the rule is void.
      expect(await http({ ...before, items: string }, after, 'request', '3.1.0')).toEqual(['none', 'none']);
    }
  });
});

describe('the count of branch combinations beside an unevaluatedItems rule (#1067)', () => {
  // The first union selects a list of strings, or the empty list. Each
  // other union has two members, and evaluates no position. The rule is void.
  const unions = (count: number) => ({
    ...array,
    allOf: [{ oneOf: first }, ...Array.from({ length: count - 1 }, () => ({ anyOf: second }))],
  });

  it('compares 64 combinations of branches', async () => {
    expect(await http(unions(6), closed(unions(6)))).toEqual(['none', 'none']);
    expect(await http(unions(6), closed(unions(6)), 'response')).toEqual(['none', 'none']);
  });

  it('keeps one group for each union above 64 combinations', async () => {
    // In the group of one union, the rule reads no branch of the first union.
    // That is the comparison from before the combinations.
    expect(await http(unions(7), closed(unions(7)))).toEqual(['breaking', 'additive']);
    expect(await http(unions(7), closed(unions(7)), 'response')).toEqual(['additive', 'breaking']);
  });

  it.each([6, 7, 21])('reports no change for two equal documents with %i unions', async (count) => {
    const tags = closed(unions(count));
    const old = await read(tags, 'request');
    const next = await read({ ...tags, description: 'The tags of the pet.' }, 'request');
    expect(diffWire(old, await read(tags, 'request')).changes).toEqual([]);
    expect(diffWire(old, next).summary).toMatchObject({ breaking: 0, additive: 0 });
    expect(diffWire(next, old).summary).toMatchObject({ breaking: 0, additive: 0 });
  });

  it('compares 21 unions before the time limit of the test', async () => {
    // 21 unions of two members have 2,097,152 combinations.
    const started = performance.now();
    expect(await http(unions(21), closed(unions(21)))).toEqual(['breaking', 'additive']);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
