import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffWire, type WireSpec } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Side = 'request' | 'response';
type Verdict = 'breaking' | 'additive' | 'none';

const string = { type: 'string' };
const integer = { type: 'integer' };
const array = { type: 'array' };
const strings = { items: string };
const head = { prefixItems: [string] };
const pair = { prefixItems: [string, integer] };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const components = {
  Any: { description: 'Any value.' },
  Empty: { maxItems: 0 },
  One: { maxItems: 1 },
  Head: head,
  Strings: { ...array, ...strings },
  NoTags: { ...array, maxItems: 0 },
  OneTag: { ...array, ...head, maxItems: 1 },
};

/** The document and its IR, as `oagen diff` hands them to the two reports. */
async function read(tags: unknown, side: Side, openapi = '3.1.0'): Promise<WireSpec> {
  const content = { 'application/json': { schema: ref('Pet') } };
  const post = {
    operationId: 'createPet',
    ...(side === 'request' && { requestBody: { required: true, content } }),
    responses: { 200: { description: 'OK', ...(side === 'response' && { content }) } },
  };
  const Pet = { type: 'object', required: ['name'], properties: { name: string, tags } };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    components: { schemas: { Pet, ...structuredClone(components) } },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

function verdict({ breaking, additive }: { breaking: number; additive: number }): Verdict {
  return breaking ? 'breaking' : additive ? 'additive' : 'none';
}

/** The verdict of each report for the edit and for its reverse. */
async function reports(before: unknown, after: unknown, side: Side, openapi?: string) {
  const old = await read(before, side, openapi);
  const next = await read(after, side, openapi);
  return {
    sdk: [verdict(diffSpecs(old.spec, next.spec).summary), verdict(diffSpecs(next.spec, old.spec).summary)],
    http: [verdict(diffWire(old, next).summary), verdict(diffWire(next, old).summary)],
  };
}

const unchanged = { sdk: ['none', 'none'], http: ['none', 'none'] };
/** A new rule rejects a request, and its removal lets a response hold more. */
const counted = {
  request: { sdk: ['breaking', 'additive'], http: ['breaking', 'additive'] },
  response: { sdk: ['additive', 'breaking'], http: ['additive', 'breaking'] },
};
const closed = (schema: object) => ({ ...schema, unevaluatedItems: false });

// The four arrays of workos/oagen#1067.
const fixtures: [string, object][] = [
  ['maxItems: 0', { ...array, maxItems: 0 }],
  ['a oneOf branch with maxItems: 0', { ...array, oneOf: [{ ...strings, minItems: 1 }, { maxItems: 0 }] }],
  [
    'typed anyOf branches',
    {
      anyOf: [
        { ...array, ...strings },
        { ...array, maxItems: 0 },
      ],
    },
  ],
  ['an anyOf branch with a prefix and maxItems: 1', { ...array, anyOf: [strings, { ...head, maxItems: 1 }] }],
];

describe.each(['3.1.0', '3.0.3'])(
  'unevaluatedItems: false on a length-limited array (OpenAPI %s, #1067)',
  (openapi) => {
    it.each(fixtures)('reports no change for %s', async (_name, tags) => {
      for (const side of ['request', 'response'] as const) {
        const old = await read(tags, side, openapi);
        const next = await read(closed(tags), side, openapi);
        expect(diffSpecs(old.spec, next.spec).changes).toEqual([]);
        expect(diffSpecs(next.spec, old.spec).changes).toEqual([]);
        expect(diffWire(old, next).changes).toEqual([]);
        expect(diffWire(next, old).changes).toEqual([]);
      }
    });
  },
);

describe('the SDK report and the HTTP report agree on a new unevaluatedItems rule (#1067)', () => {
  const noPosition: [string, object][] = [
    ['a prefix and maxItems at its length', { ...array, ...head, maxItems: 1 }],
    ['maxItems below the prefix length', { ...array, ...pair, maxItems: 1 }],
    ['a prefix and maxItems: 0', { ...array, ...head, maxItems: 0 }],
    ['minItems and maxItems at the prefix length', { ...array, ...pair, minItems: 2, maxItems: 2 }],
    ['maxItems: 0 with no type', { maxItems: 0 }],
    ['a type list', { type: ['array', 'null'], ...head, maxItems: 1 }],
    ['maxItems in an allOf member', { ...array, allOf: [{ maxItems: 0 }] }],
    ['maxItems in an allOf member beside the prefix', { ...array, ...head, allOf: [{ maxItems: 1 }] }],
    ['maxItems in a $ref target', { ...array, allOf: [ref('Empty')] }],
    ['maxItems in a $ref target beside the prefix', { ...array, ...head, allOf: [ref('One')] }],
    ['a $ref to a limited tuple', ref('OneTag')],
    ['an allOf of a $ref to a limited tuple', { allOf: [ref('OneTag')] }],
    [
      'the prefix beside branches that each have a limit',
      { ...array, ...head, anyOf: [{ maxItems: 1 }, { maxItems: 0 }] },
    ],
    ['maxItems: 0 beside a union', { ...array, maxItems: 0, anyOf: [{ minItems: 0 }, { title: 'Tags' }] }],
    // The SDK types carry the limit that each branch of a union that types nothing writes.
    [
      'maxItems: 0 in each branch of a union that types nothing',
      { ...array, anyOf: [{ maxItems: 0 }, { maxItems: 0, title: 'Tags' }] },
    ],
    ['a branch that is a $ref', { ...array, anyOf: [strings, ref('Empty')] }],
    ['typed $ref branches without a prefix', { anyOf: [ref('Strings'), ref('NoTags')] }],
    ['typed $ref branches with a prefix', { anyOf: [ref('Strings'), ref('OneTag')] }],
    ['an allOf in a branch', { ...array, anyOf: [strings, { allOf: [{ maxItems: 0 }] }] }],
    ['a union in a branch', { ...array, anyOf: [strings, { anyOf: [{ maxItems: 0 }, { items: integer }] }] }],
    ['a union in an allOf member', { ...array, allOf: [{ oneOf: [{ maxItems: 0 }, strings] }] }],
    ['a null branch', { oneOf: [{ type: 'null' }, { ...array, maxItems: 0 }] }],
    ['a null branch beside a limited tuple', { anyOf: [{ type: 'null' }, { ...array, ...head, maxItems: 1 }] }],
    ['a contains beside maxItems: 0', { ...array, contains: integer, maxItems: 0 }],
    ['a contains beside a prefix and maxItems', { ...array, ...head, contains: integer, maxItems: 1 }],
    ['a branch with items: false', { ...array, anyOf: [strings, { items: false }] }],
    ['a branch with a prefix and items: false', { ...array, anyOf: [strings, { ...head, items: false }] }],
  ];

  it.each(noPosition)('reports no change for %s', async (_name, tags) => {
    for (const side of ['request', 'response'] as const) {
      expect(await reports(tags, closed(tags), side)).toEqual(unchanged);
    }
  });

  const position: [string, object][] = [
    ['maxItems: 1 with no prefix', { ...array, maxItems: 1 }],
    ['maxItems above the prefix length', { ...array, ...head, maxItems: 2 }],
    ['maxItems above the prefix length in a branch', { ...array, anyOf: [strings, { ...head, maxItems: 2 }] }],
    ['one branch whose limit is above the prefix', { ...array, ...head, anyOf: [{ maxItems: 1 }, { maxItems: 2 }] }],
    ['one branch whose prefix is below the limit', { ...array, maxItems: 2, anyOf: [pair, head] }],
    ['a contains beside maxItems: 1', { ...array, contains: integer, maxItems: 1 }],
    ['a contains beside maxItems above the prefix', { ...array, ...head, contains: integer, maxItems: 2 }],
    ['maxItems in a not', { ...array, not: { maxItems: 0 } }],
    [
      'maxItems: 0 in one branch of a union that types nothing',
      { ...array, anyOf: [{ maxItems: 0 }, { minItems: 2 }] },
    ],
    ['branch limits that leave a position', { ...array, anyOf: [{ maxItems: 1 }, { maxItems: 2 }] }],
    ['maxItems of an item', { ...array, prefixItems: [{ ...array, maxItems: 0 }] }],
  ];

  it.each(position)('counts the rule for %s', async (_name, tags) => {
    for (const side of ['request', 'response'] as const) {
      expect(await reports(tags, closed(tags), side)).toEqual(counted[side]);
    }
  });

  // The rule goes only where the IR carries what leaves it no position: `maxItems` of the schema or
  // of a branch that is a variant, or a closed tuple. Here the IR carries no such prefix or limit,
  // so the SDK report counts the rule as on main. The HTTP report reads each of these as no change.
  const notCarried: [string, object][] = [
    ['a prefix in an allOf member', { ...array, maxItems: 1, allOf: [head] }],
    ['a prefix and maxItems in two allOf members', { ...array, allOf: [head, { maxItems: 1 }] }],
    ['a prefix in a $ref target', { ...array, maxItems: 1, allOf: [ref('Head')] }],
    ['maxItems beside a $ref to a prefix', { ...ref('Head'), ...array, maxItems: 1 }],
    ['a prefix with no type', { ...head, maxItems: 1 }],
    ['a branch prefix under the limit of the schema', { ...array, maxItems: 1, anyOf: [head, strings] }],
    ['a branch limit over the prefix of the schema', { ...array, ...head, anyOf: [{ maxItems: 1 }, strings] }],
    [
      'branch prefixes in a union that types nothing',
      { ...array, maxItems: 2, anyOf: [pair, { prefixItems: [integer, string] }] },
    ],
    ['a branch tuple in a union that types nothing', { ...array, anyOf: [{ ...head, maxItems: 1 }, { maxItems: 0 }] }],
  ];

  it.each(notCarried)('counts the rule beside %s, which the IR does not carry', async (_name, tags) => {
    for (const side of ['request', 'response'] as const) {
      expect(await reports(tags, closed(tags), side)).toEqual({ sdk: counted[side].sdk, http: ['none', 'none'] });
    }
  });

  // One edit brings the rule together with the limit or the prefix that leaves it no position.
  // An array that the old schema admitted is no longer valid, so each report gives a breaking change.
  it.each<[string, object, object]>([
    ['limits in each branch', array, { ...array, anyOf: [{ maxItems: 0 }, { maxItems: 0, title: 'x' }] }],
    [
      'a prefix in each branch',
      { ...array, maxItems: 2 },
      { ...array, maxItems: 2, anyOf: [pair, { prefixItems: [integer, string] }] },
    ],
    ['a prefix in an allOf member', { ...array, maxItems: 1 }, { ...array, maxItems: 1, allOf: [head] }],
    ['a prefix in a $ref target', { ...array, maxItems: 1 }, { ...array, maxItems: 1, allOf: [ref('Head')] }],
    ['a limit on a tuple', { ...array, ...head }, { ...array, ...head, maxItems: 1 }],
    ['a limit of zero', array, { ...array, maxItems: 0 }],
  ])('reports an edit that brings the rule with %s', async (_name, before, after) => {
    expect(await reports(before, closed(after), 'request')).toEqual(counted.request);
    // On a response the edit takes values away, so it is additive for a reader.
    const response = await reports(before, closed(after), 'response');
    expect([response.sdk[0], response.http[0]]).toEqual(['additive', 'additive']);
  });

  it('reports a prefix that comes with the rule in a branch as a new type of the variant', async () => {
    // The IR carries the branch as the closed tuple, so the edit is a change of a variant type.
    const before = { ...array, anyOf: [strings, { maxItems: 1 }] };
    const after = { ...array, anyOf: [strings, { ...head, maxItems: 1 }], unevaluatedItems: false };
    const request = await reports(before, after, 'request');
    expect([request.sdk[0], request.http[0]]).toEqual(['breaking', 'breaking']);
  });

  it('reports the rule after a prefix in an allOf member when the limit rises', async () => {
    // The old limit kept each array in that prefix, and the IR does not carry the prefix.
    const before = { ...array, maxItems: 1 };
    const after = { ...array, maxItems: 5, allOf: [head], unevaluatedItems: false };
    expect(await reports(before, after, 'request')).toEqual({
      sdk: ['breaking', 'breaking'],
      http: ['breaking', 'additive'],
    });
  });

  it('reads the limit of a nested array', async () => {
    const nested = (tags: object) => ({ ...array, items: tags });
    for (const side of ['request', 'response'] as const) {
      for (const [, tags] of [...fixtures, noPosition[0]]) {
        expect(await reports(nested(tags), nested(closed(tags)), side)).toEqual(unchanged);
      }
      expect(await reports(nested(position[1][1]), nested(closed(position[1][1])), side)).toEqual(counted[side]);
    }
  });

  it('types the tail by a rule that is a schema, with a length limit or without one', async () => {
    // The rule is the type of the items after the prefix, as the same schema in items is (#988).
    const typed = { unevaluatedItems: integer };
    const empty = { ...array, maxItems: 0 };
    const limited = { ...array, ...head, maxItems: 1 };
    for (const side of ['request', 'response'] as const) {
      expect(await reports({ ...empty, items: integer }, { ...empty, ...typed }, side)).toEqual(unchanged);
      expect(await reports({ ...limited, items: integer }, { ...limited, ...typed }, side)).toEqual(unchanged);
      // No array holds an item there, so the HTTP report gives no change. The SDK report gives
      // the new item type, as it does for a written items.
      expect(await reports(empty, { ...empty, ...typed }, side)).toEqual({
        sdk: ['breaking', 'breaking'],
        http: ['none', 'none'],
      });
      expect(await reports(empty, { ...empty, items: integer }, side)).toEqual({
        sdk: ['breaking', 'breaking'],
        http: ['none', 'none'],
      });
    }
    // The tuple without the rule is closed by its limit. With the rule it has a typed tail.
    expect(await reports(limited, { ...limited, ...typed }, 'request')).toEqual({
      sdk: ['additive', 'breaking'],
      http: ['none', 'none'],
    });
    expect(await reports(limited, { ...limited, ...typed }, 'response')).toEqual({
      sdk: ['breaking', 'additive'],
      http: ['none', 'none'],
    });
  });

  it('keeps the item type of a rule that is a schema when the limit comes, rises or goes', async () => {
    const ruled = { ...array, unevaluatedItems: integer };
    // A limit that comes rejects a request. A limit that rises or goes admits more.
    expect(await reports(ruled, { ...ruled, maxItems: 0 }, 'request')).toEqual(counted.request);
    expect(await reports({ ...ruled, maxItems: 0 }, { ...ruled, maxItems: 1 }, 'request')).toEqual({
      sdk: ['additive', 'breaking'],
      http: ['additive', 'breaking'],
    });
    const tuple = { ...array, ...head, unevaluatedItems: integer };
    expect(await reports(tuple, { ...tuple, maxItems: 1 }, 'request')).toEqual(counted.request);
    expect(await reports({ ...tuple, maxItems: 1 }, { ...tuple, maxItems: 2 }, 'request')).toEqual({
      sdk: ['additive', 'breaking'],
      http: ['additive', 'breaking'],
    });
    // On a response the SDK report gives a changed limit as additive in each direction.
    for (const [before, after] of [
      [ruled, { ...ruled, maxItems: 0 }],
      [tuple, { ...tuple, maxItems: 1 }],
    ]) {
      expect(await reports(before, after, 'response')).toEqual({
        sdk: ['additive', 'additive'],
        http: ['additive', 'breaking'],
      });
    }
  });

  it('reads a limited tuple as the closed tuple where its tail types no item', async () => {
    const limited = { ...array, ...head, maxItems: 1 };
    for (const side of ['request', 'response'] as const) {
      expect(await reports(closed(limited), { ...limited, items: false }, side)).toEqual(unchanged);
      for (const items of [false, {}, true, { description: 'More tags.' }]) {
        expect(await reports(limited, { ...limited, items }, side)).toEqual(unchanged);
      }
      // The limit is the edit: an array of two items is a value of the old tuple only.
      expect(await reports({ ...array, ...head }, limited, side)).toEqual(counted[side]);
      expect(await reports({ ...array, ...head, maxItems: 2 }, limited, side)).toEqual(counted[side]);
    }
  });

  it('keeps a limited tuple closed beside a keyword that evaluates a position', async () => {
    const limited = { ...array, ...head, maxItems: 1 };
    // A contains that needs no match changes no value. It is a new keyword, and no new type.
    const matched = { ...limited, contains: integer, minContains: 0 };
    for (const side of ['request', 'response'] as const) {
      expect((await reports(limited, matched, side)).sdk).toEqual(['additive', 'additive']);
      expect(await reports(matched, closed(matched), side)).toEqual(unchanged);
      expect(await reports(matched, { ...matched, items: false }, side)).toEqual(unchanged);
      // A contains that needs a match is a new rule, and the tuple stays closed.
      expect(await reports(limited, { ...limited, contains: integer }, side)).toEqual(counted[side]);
      expect(await reports(limited, { ...limited, allOf: [pair] }, side)).toEqual(unchanged);
    }
  });
});

describe('a length-limited array at each site that holds a schema (#1067)', () => {
  const json = (schema: unknown) => ({ 'application/json': { schema } });
  const done = { description: 'OK' };
  const get = (operation: object) => ({ paths: { '/pets': { get: { operationId: 'listPets', ...operation } } } });
  const post = (body: unknown) => ({
    paths: {
      '/pets': { post: { operationId: 'createPet', requestBody: { content: json(body) }, responses: { 204: done } } },
    },
  });
  // Each site with the side that reads its values: a server reads a request, a client reads a response.
  const sites: [string, 'request' | 'response', (tags: unknown) => object][] = [
    [
      'a query parameter',
      'request',
      (tags) => get({ parameters: [{ name: 'tags', in: 'query', schema: tags }], responses: { 200: done } }),
    ],
    [
      'a header parameter',
      'request',
      (tags) => get({ parameters: [{ name: 'X-Tags', in: 'header', schema: tags }], responses: { 200: done } }),
    ],
    [
      'a response header',
      'response',
      (tags) => get({ responses: { 200: { ...done, headers: { 'X-Tags': { schema: tags } } } } }),
    ],
    ['a request body', 'request', (tags) => post(tags)],
    ['a response body', 'response', (tags) => get({ responses: { 200: { ...done, content: json(tags) } } })],
    ['a map value', 'request', (tags) => post({ type: 'object', additionalProperties: tags })],
    [
      'a component',
      'request',
      (tags) => ({
        ...post({ type: 'object', properties: { tags: ref('Tags') } }),
        components: { schemas: { Tags: tags } },
      }),
    ],
    [
      'a webhook payload',
      'response',
      (tags) => ({
        paths: {},
        webhooks: {
          petTagged: {
            post: {
              operationId: 'petTagged',
              requestBody: { content: json({ type: 'object', properties: { tags } }) },
              responses: { 200: done },
            },
          },
        },
      }),
    ],
  ];

  async function at(site: (tags: unknown) => object, tags: unknown): Promise<WireSpec> {
    const doc = { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, ...site(tags) };
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
    return { doc, spec };
  }

  it.each(sites)('reads the limit in %s', async (_name, side, site) => {
    for (const tags of [fixtures[0][1], fixtures[1][1], { ...array, ...head, maxItems: 1 }]) {
      const old = await at(site, tags);
      const next = await at(site, closed(tags));
      expect(diffSpecs(old.spec, next.spec).changes).toEqual([]);
      expect(diffSpecs(next.spec, old.spec).changes).toEqual([]);
      expect(diffWire(old, next).changes).toEqual([]);
      expect(diffWire(next, old).changes).toEqual([]);
    }
    const open = { ...array, ...head, maxItems: 2 };
    const old = await at(site, open);
    const next = await at(site, closed(open));
    expect({
      sdk: [verdict(diffSpecs(old.spec, next.spec).summary), verdict(diffSpecs(next.spec, old.spec).summary)],
      http: [verdict(diffWire(old, next).summary), verdict(diffWire(next, old).summary)],
    }).toEqual(counted[side]);
  });
});

describe('an unevaluatedItems rule against the length limit of the other side (#1067)', () => {
  const sdk = async (before: unknown, after: unknown, side: Side) => (await reports(before, after, side)).sdk;

  it('counts no rule for arrays that the other limit kept empty', async () => {
    // The rule comes while the limit rises: each old array is empty, and the rule admits it.
    const empty = { ...array, maxItems: 0 };
    expect(await sdk(empty, { ...array, maxItems: 5, unevaluatedItems: false }, 'request')).toEqual([
      'additive',
      'breaking',
    ]);
    expect(await sdk(empty, { ...array, maxItems: 5, allOf: [{ unevaluatedItems: false }] }, 'request')).toEqual([
      'additive',
      'breaking',
    ]);
    // Known limit: a rule with no prefix admits the empty array only, as maxItems: 0 does, and the
    // HTTP report gives no change here. The SDK report compares the keyword maxItems, as on main.
    const ruled = closed(array);
    expect(await reports(ruled, { ...ruled, maxItems: 0 }, 'request')).toEqual({
      sdk: ['breaking', 'additive'],
      http: ['none', 'none'],
    });
    expect(await sdk(ruled, { ...ruled, maxItems: 0 }, 'response')).toEqual(['additive', 'additive']);
  });

  it('counts no rule for arrays that the other limit kept in the tuple prefix', async () => {
    // With the limit the tuple is closed. Without it, an item that matches contains can follow the prefix.
    const tags = { ...array, ...head, contains: integer, unevaluatedItems: false };
    const limited = { ...tags, maxItems: 1 };
    expect(await reports(tags, limited, 'request')).toEqual(counted.request);
    expect(await reports(tags, limited, 'response')).toEqual(counted.response);
    // The rule comes while the limit rises from the prefix length.
    const before = { ...array, ...head, contains: string, maxItems: 1 };
    const after = { ...array, ...head, contains: string, maxItems: 3, unevaluatedItems: false };
    expect(await reports(before, after, 'request')).toEqual({
      sdk: ['additive', 'breaking'],
      http: ['additive', 'breaking'],
    });
  });

  it('counts the rule where the other limit left a position', async () => {
    const limited = { ...array, maxItems: 1 };
    expect(await sdk(limited, { ...array, maxItems: 5, unevaluatedItems: false }, 'request')).toEqual([
      'breaking',
      'breaking',
    ]);
    const tuple = { ...array, ...head, contains: string };
    expect(await sdk({ ...tuple, maxItems: 2 }, { ...tuple, maxItems: 3, unevaluatedItems: false }, 'request')).toEqual(
      ['breaking', 'breaking'],
    );
  });
});

// In an OAS 3.0 document a keyword beside a $ref has no effect. The constraints of the SDK types
// carry a maxItems that stands there, but it closes no tuple and leaves the rule its positions.
describe('a maxItems beside a $ref against an unevaluatedItems rule (#1067)', () => {
  const beside = (name: string, maxItems: number) => ({ ...ref(name), maxItems });

  const ruled: [string, object][] = [
    ['a tuple, with the limit in an allOf member', { ...array, ...head, allOf: [beside('Head', 1)] }],
    ['an array, with the limit 0 in an allOf member', { ...array, allOf: [beside('Head', 0)] }],
    ['an array, with a $ref to a schema with no prefix', { ...array, allOf: [beside('Any', 0)] }],
    [
      'a tuple, with a higher limit in a second member',
      { ...array, ...head, allOf: [beside('Any', 1), { maxItems: 2 }] },
    ],
  ];

  it.each(ruled)('counts the rule in OpenAPI 3.0.3 on %s', async (_name, tags) => {
    for (const side of ['request', 'response'] as const) {
      expect(await reports(tags, closed(tags), side, '3.0.3')).toEqual(counted[side]);
    }
  });

  it.each(ruled.slice(0, 3))('counts no rule in OpenAPI 3.1.0 on %s', async (_name, tags) => {
    for (const side of ['request', 'response'] as const) {
      expect(await reports(tags, closed(tags), side, '3.1.0')).toEqual(unchanged);
    }
  });

  it('reads the lowest limit in OpenAPI 3.1.0, where the limit beside a $ref counts', async () => {
    // The limit beside the $ref is the lowest one, and it leaves no position after the prefix.
    const [, tags] = ruled[3];
    expect(await reports(tags, closed(tags), 'request', '3.1.0')).toEqual(unchanged);
    const open = { ...array, ...head, allOf: [beside('Any', 2), { maxItems: 3 }] };
    expect(await reports(open, closed(open), 'request', '3.1.0')).toEqual(counted.request);
  });

  it('counts the rule in OpenAPI 3.0.3 on a nullable tuple', async () => {
    const tags = { ...array, nullable: true, ...head, allOf: [beside('Head', 1)] };
    for (const side of ['request', 'response'] as const) {
      expect(await reports(tags, closed(tags), side, '3.0.3')).toEqual(counted[side]);
    }
  });

  it.each<[string, object, object]>([
    ['an array', { ...array, allOf: [beside('Any', 0)] }, { ...array, allOf: [ref('Any')] }],
    ['a tuple', { ...array, ...head, allOf: [beside('Any', 1)] }, { ...array, ...head, allOf: [ref('Any')] }],
  ])('reads the rule that comes where the limit goes, on %s', async (_name, before, plain) => {
    const after = closed(plain);
    // OAS 3.0: the limit had no effect, so the rule rejects arrays that were valid.
    expect(await reports(before, after, 'request', '3.0.3')).toEqual({
      sdk: ['breaking', 'breaking'],
      http: ['breaking', 'additive'],
    });
    expect(await reports(before, after, 'response', '3.0.3')).toEqual(counted.response);
    // OAS 3.1: the limit kept each array in the positions that the rule does not check.
    expect(await reports(before, after, 'request', '3.1.0')).toEqual({
      sdk: ['additive', 'breaking'],
      http: ['none', 'none'],
    });
    expect(await reports(before, after, 'response', '3.1.0')).toEqual({
      sdk: ['additive', 'additive'],
      http: ['none', 'none'],
    });
  });

  // A limit in a $ref target or in a member with no $ref has its effect in the two versions.
  it.each<[string, object]>([
    ['a tuple, with the limit in a $ref target', { ...array, ...head, allOf: [ref('One')] }],
    ['a tuple, with the limit in a member with no $ref', { ...array, ...head, allOf: [{ maxItems: 1 }] }],
    ['an array, with the limit 0 in a $ref target', { ...array, allOf: [ref('Empty')] }],
  ])('counts no rule in the two versions on %s', async (_name, tags) => {
    for (const openapi of ['3.0.3', '3.1.0']) {
      for (const side of ['request', 'response'] as const) {
        expect(await reports(tags, closed(tags), side, openapi)).toEqual(unchanged);
      }
    }
  });

  it('keeps the verdict of a limit that comes beside a rule in OpenAPI 3.0.3', async () => {
    // The limit is the schema's own, so it has its effect, and the parser reads no rule beside it.
    const ruledArray = closed(array);
    expect((await reports(ruledArray, { ...ruledArray, maxItems: 0 }, 'request', '3.0.3')).sdk).toEqual([
      'breaking',
      'additive',
    ]);
  });
});
