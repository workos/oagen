import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffWire, type WireSpec } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Site = 'request' | 'response' | 'query';
type Verdict = 'breaking' | 'additive' | 'none';

const string = { type: 'string' };
const array = { type: 'array' };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

/** The document and its IR, as `oagen diff` hands them to the two reports. `tags` is a field of `Pet`, or the schema of a query parameter. */
async function read(tags: unknown, site: Site, openapi: string): Promise<WireSpec> {
  const content = { 'application/json': { schema: ref('Pet') } };
  const post = {
    operationId: 'createPet',
    ...(site === 'query' && { parameters: [{ name: 'tags', in: 'query', schema: tags }] }),
    ...(site === 'request' && { requestBody: { required: true, content } }),
    responses: { 200: { description: 'OK', ...(site === 'response' && { content }) } },
  };
  const Pet = { type: 'object', required: ['name'], properties: { name: string, ...(site !== 'query' && { tags }) } };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    components: { schemas: { Pet, Empty: { maxItems: 0 } } },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

function verdict({ breaking, additive }: { breaking: number; additive: number }): Verdict {
  return breaking ? 'breaking' : additive ? 'additive' : 'none';
}

/** The verdict of each report for the edit and for its reverse. */
async function reports(before: unknown, after: unknown, site: Site, openapi: string) {
  const old = await read(before, site, openapi);
  const next = await read(after, site, openapi);
  return {
    sdk: [verdict(diffSpecs(old.spec, next.spec).summary), verdict(diffSpecs(next.spec, old.spec).summary)],
    http: [verdict(diffWire(old, next).summary), verdict(diffWire(next, old).summary)],
  };
}

const unchanged = { sdk: ['none', 'none'], http: ['none', 'none'] };
/** A new limit rejects what a caller sends. */
const tightened = { sdk: ['breaking', 'additive'], http: ['breaking', 'additive'] };

describe.each(['3.1.0', '3.0.3'])(
  'a limit that each branch of a union that types nothing writes (OpenAPI %s, #1067)',
  (openapi) => {
    // Each row: the schema before, the schema after, and the schema after with the limit written on the schema.
    const edits: [string, object, object, object][] = [
      [
        'maxItems: 0 in each branch of a new anyOf',
        array,
        { ...array, anyOf: [{ maxItems: 0 }, { maxItems: 0, title: 'None' }] },
        { ...array, maxItems: 0 },
      ],
      [
        'a maxItems in each branch of a new oneOf',
        array,
        { ...array, oneOf: [{ maxItems: 1, minItems: 1 }, { maxItems: 0 }] },
        { ...array, maxItems: 1 },
      ],
      [
        'a lower maxItems in each branch',
        { ...array, anyOf: [{ maxItems: 2 }, { maxItems: 2, title: 'Pair' }] },
        { ...array, anyOf: [{ maxItems: 0 }, { maxItems: 0, title: 'None' }] },
        { ...array, maxItems: 0 },
      ],
      [
        'a third branch that lowers the loosest limit',
        { ...array, anyOf: [{ maxItems: 1 }, { maxItems: 3 }] },
        { ...array, anyOf: [{ maxItems: 1 }, { maxItems: 2 }, { maxItems: 0 }] },
        { ...array, maxItems: 2 },
      ],
      [
        'a maxLength in each branch, on a string',
        string,
        { ...string, anyOf: [{ maxLength: 3 }, { maxLength: 5 }] },
        { ...string, maxLength: 5 },
      ],
    ];

    it.each(edits)('reports %s in the two reports, on a request and on a parameter', async (_name, before, after) => {
      expect(await reports(before, after, 'request', openapi)).toEqual(tightened);
      expect(await reports(before, after, 'query', openapi)).toEqual(tightened);
    });

    it.each(edits)(
      'reports %s as it reports the limit written on the schema',
      async (_name, before, after, written) => {
        for (const site of ['request', 'response', 'query'] as const) {
          const union = await reports(before, after, site, openapi);
          expect(union.sdk).toEqual((await reports(before, written, site, openapi)).sdk);
          // The union and the limit on the schema are one document to the SDK report. The HTTP
          // report gives no change for an `anyOf`; for a `oneOf` it does not prove the two equal.
          const twins = await reports(after, written, site, openapi);
          expect(twins.sdk).toEqual(['none', 'none']);
          if ('anyOf' in after) expect(twins.http).toEqual(['none', 'none']);
          // On a response the new limit takes values away, and its removal gives a reader more.
          if (site === 'response') expect(union.http).toEqual(['additive', 'breaking']);
        }
      },
    );

    // Near misses: the loosest branch admits the same values before and after.
    it.each<[string, object, object]>([
      [
        'a limit in one branch, beside a branch with no limit',
        array,
        { ...array, anyOf: [{ maxItems: 0 }, { title: 'Open' }] },
      ],
      ['branches that write titles only', array, { ...array, anyOf: [{ title: 'One' }, { title: 'Other' }] }],
      [
        'an edit of a limit that is not the loosest one',
        { ...array, anyOf: [{ maxItems: 2 }, { maxItems: 3 }] },
        { ...array, anyOf: [{ maxItems: 1 }, { maxItems: 3 }] },
      ],
      [
        'a branch that repeats the loosest limit',
        { ...array, anyOf: [{ maxItems: 1 }, { maxItems: 3 }] },
        { ...array, anyOf: [{ maxItems: 1 }, { maxItems: 3 }, { maxItems: 3, title: 'Three' }] },
      ],
      [
        'a limit that the schema writes too',
        { ...array, maxItems: 0 },
        { ...array, maxItems: 0, anyOf: [{ maxItems: 0 }, { maxItems: 0, title: 'None' }] },
      ],
    ])('reports no change for %s', async (_name, before, after) => {
      for (const site of ['request', 'response', 'query'] as const) {
        expect(await reports(before, after, site, openapi)).toEqual(unchanged);
      }
    });

    // The SDK types carry only a limit that each branch writes. These unions leave nothing in the
    // SDK types, so the SDK report has no change. The HTTP report compares the values.
    it.each<[string, object, object]>([
      ['branches with no keyword in common', array, { ...array, oneOf: [{ maxItems: 0 }, { minItems: 2 }] }],
      [
        'an edit of a limit that one branch alone writes',
        { ...array, oneOf: [{ maxItems: 0 }, { minItems: 2 }] },
        { ...array, oneOf: [{ maxItems: 0 }, { minItems: 3 }] },
      ],
    ])('gives no SDK change for %s, a stated limit', async (_name, before, after) => {
      const result = await reports(before, after, 'request', openapi);
      expect(result.sdk).toEqual(['none', 'none']);
      expect(result.http[0]).toBe('breaking');
    });

    it('keeps the type change of a union that types the schema', async () => {
      // A `$ref` branch makes the union one that types the schema: each variant has its limit.
      const typed = { ...array, anyOf: [ref('Empty'), { maxItems: 0, title: 'None' }] };
      expect((await reports(array, typed, 'request', openapi)).sdk).toEqual(['breaking', 'breaking']);
    });
  },
);
