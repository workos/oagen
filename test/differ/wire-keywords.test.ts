import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DECLARATION_MAPS,
  NESTED_DECLARATIONS,
  hasDefaultEntries,
  isAnnotation,
  namesDeclaration,
} from '../../src/differ/wire-keywords.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Doc = Record<string, unknown>;

const text = { type: 'string' };
const one = { breaking: 0, additive: 0, documentation: 1 };
const body = '/paths/~1pets/post/requestBody';

async function api(requestBody: Doc, components: Doc = {}, security?: Doc[]) {
  const post = { operationId: 'createPet', requestBody, responses: { 204: { description: 'OK' } }, security };
  const doc = { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } }, components };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}
const json = (schema: Doc) => ({ content: { 'application/json': { schema } } });
const located = (changes: ReturnType<typeof diffWire>['changes']) =>
  changes.map((change) => [
    change.operation,
    change.classification,
    change.keyword,
    change.oldPointer,
    change.newPointer,
  ]);

describe('the keywords that the two documentation walks follow', () => {
  // The verdict (`documentation: 1`) and the located entry come from two
  // walks. Each keyword of the two lists must give the two results.
  it.each([...DECLARATION_MAPS])('follows an entry of the map `%s`', async (key) => {
    const site = (description: string) => ({ ...json(text), [key]: { 'text/plain': { description } } });
    const report = diffWire(await api(site('a')), await api(site('b')), true);
    const at = `${body}/${key}/text~1plain/description`;
    expect(report.summary).toEqual(one);
    expect(located(report.changes)).toEqual([['POST /pets', 'documentation', 'description', at, at]]);
  });

  it.each([...NESTED_DECLARATIONS])('follows the declaration below `%s`', async (key) => {
    const site = (description: string) => ({ ...json(text), [key]: { description } });
    const report = diffWire(await api(site('a')), await api(site('b')), true);
    const at = `${body}/${key}/description`;
    expect(report.summary).toEqual(one);
    expect(located(report.changes)).toEqual([['POST /pets', 'documentation', 'description', at, at]]);
  });

  // Only a part of a form has a default entry. For each other map, an
  // entry that one document does not have is an addition, not an edit.
  it.each([...DECLARATION_MAPS])('reads an entry that only one document has below `%s`', async (key) => {
    const before = await api(json(text));
    const after = await api({ ...json(text), [key]: { 'text/plain': { description: 'a' } } });
    const at = `${body}/${key}/text~1plain/description`;
    const entry = ['POST /pets', 'documentation', 'description', undefined, at];
    const expected = hasDefaultEntries(key) ? [entry] : [];
    const report = diffWire(before, after, true);
    expect(located(report.changes).filter(([, classification]) => classification === 'documentation')).toEqual(
      expected,
    );
    expect(report.summary.documentation).toBe(expected.length);
    expect(diffWire(before, after).summary.documentation).toBe(expected.length);
  });

  it('gives a default entry to the parts of `encoding` only', () => {
    expect([...DECLARATION_MAPS].filter(hasDefaultEntries)).toEqual(['encoding']);
  });

  it('has `encoding` and each schema keyword in the lists', () => {
    for (const key of ['encoding', 'headers', 'content', 'properties', '$defs', 'definitions', 'flows']) {
      expect(DECLARATION_MAPS.has(key)).toBe(true);
    }
    for (const key of ['schema', 'items', 'additionalItems', 'unevaluatedItems', 'not']) {
      expect(NESTED_DECLARATIONS.has(key)).toBe(true);
    }
  });

  it('tells an annotation from a keyword, and an extension of `flows` from a flow', () => {
    expect(['description', 'example', 'deprecated', 'x-note'].map(isAnnotation)).toEqual([true, true, true, true]);
    expect(['type', 'default', 'contentType', 'xml'].map(isAnnotation)).toEqual([false, false, false, false]);
    expect(namesDeclaration('flows', 'implicit')).toBe(true);
    expect(namesDeclaration('flows', 'x-note')).toBe(false);
    expect(namesDeclaration('headers', 'x-note')).toBe(true);
    expect(namesDeclaration('properties', 'x-note')).toBe(true);
  });
});

describe('annotations below keywords that the verdict did not follow', () => {
  it.each(['definitions', '$defs'])('reports a description below `%s`', async (key) => {
    const schema = (description: string) => ({ type: 'object', [key]: { Tag: { ...text, description } } });
    const report = diffWire(await api(json(schema('a'))), await api(json(schema('b'))), true);
    const at = `${body}/content/application~1json/schema/${key}/Tag/description`;
    expect(report.summary).toEqual(one);
    expect(located(report.changes)).toEqual([['POST /pets', 'documentation', 'description', at, at]]);
  });

  it.each(['additionalItems', 'items'])('reports a description below `%s`', async (key) => {
    const schema = (description: string) => ({ type: 'array', [key]: { ...text, description } });
    const report = diffWire(await api(json(schema('a'))), await api(json(schema('b'))), true);
    const at = `${body}/content/application~1json/schema/${key}/description`;
    expect(report.summary).toEqual(one);
    expect(located(report.changes)).toEqual([['POST /pets', 'documentation', 'description', at, at]]);
  });

  const flow = { tokenUrl: 'https://example.com/token', scopes: { read: 'Read pets.' } };
  const oauth = (flows: Doc) =>
    api(json(text), { securitySchemes: { petAuth: { type: 'oauth2', flows } } }, [{ petAuth: ['read'] }]);

  it('reports an extension of an OAuth flow one time for the document', async () => {
    const before = await oauth({ clientCredentials: { ...flow, 'x-note': 'a' } });
    const after = await oauth({ clientCredentials: { ...flow, 'x-note': 'b' } });
    const at = '/components/securitySchemes/petAuth/flows/clientCredentials/x-note';
    for (const report of [diffWire(before, after, true), diffWire(after, before, true)]) {
      expect(report.summary).toEqual(one);
      expect(located(report.changes)).toEqual([[undefined, 'documentation', 'x-note', at, at]]);
    }
  });

  it('gives no entry without an exact keyword for an extension of `flows`', async () => {
    const before = await oauth({ clientCredentials: flow, 'x-flow': { description: 'a' } });
    const after = await oauth({ clientCredentials: flow, 'x-flow': { description: 'b' } });
    const report = diffWire(before, after, true);
    expect(report.changes.map((change) => change.keyword)).not.toContain('documentation');
  });
});
