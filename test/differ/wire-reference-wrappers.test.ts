import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

const color = { $ref: '#/components/schemas/Color' };
const size = { $ref: '#/components/schemas/Size' };
const string = { type: 'string' };
const integer = { type: 'integer' };
const nil = { type: 'null' };
const versions = ['3.0.3', '3.1.0'];
const requestSchema = '/paths/~1pets/post/requestBody/content/application~1json/schema';
const responseSchema = '/paths/~1pets/post/responses/200/content/application~1json/schema';

/** Write a null member in the spelling of each OpenAPI version. */
function nullable(openapi: string, keyword: string, members: object[]) {
  return openapi === '3.0.3' ? { [keyword]: members, nullable: true } : { [keyword]: [...members, nil] };
}

async function pets(properties: object, values = ['black', 'white'], openapi = '3.1.0') {
  const schema = { type: 'object', required: Object.keys(properties), properties };
  const content = { 'application/json': { schema } };
  const post = {
    operationId: 'createPet',
    requestBody: { content },
    responses: { 200: { description: 'OK', content } },
  };
  const schemas = { Color: { ...string, enum: values }, Size: { ...string, enum: ['s', 'm'] } };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    components: { schemas },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

it('can isolate two opened enums without turning a component into its own union (#1017)', async () => {
  const closed = await pets({ color, size: { oneOf: [size, nil] } });
  const open = await pets({ color: { anyOf: [color, string] }, size: { anyOf: [size, string, nil] } });
  for (const [a, b] of [
    [closed, open],
    [open, closed],
  ]) {
    const report = diffWire(a, b, true);
    expect(new Set(report.changes.map((entry) => entry.kind))).toEqual(
      new Set(diffWire(a, b).changes.map((entry) => entry.kind)),
    );
    for (const change of report.changes) {
      expect(change.newPointer ?? change.oldPointer).toContain('/properties/size/');
    }
  }
});

it('keeps union membership at the use site and independent changes at their component', async () => {
  const closed = await pets({ color, tag: string });
  const changed = await pets({ color: { anyOf: [color, { type: 'integer' }] }, tag: string }, [
    'black',
    'white',
    'grey',
  ]);
  const changes = diffWire(closed, changed, true).changes.filter((entry) => entry.kind === 'response-body-changed');
  expect(changes).toMatchObject([
    { keyword: 'enum', newPointer: '/components/schemas/Color/enum', classification: 'breaking' },
    {
      keyword: 'anyOf',
      newPointer: '/paths/~1pets/post/responses/200/content/application~1json/schema/properties/color/anyOf',
      classification: 'breaking',
    },
  ]);
});

it.each(versions)('reports a reference two wrappers deep at its use site (OpenAPI %s)', async (openapi) => {
  const closed = await pets({ color }, undefined, openapi);
  const open = await pets({ color: { oneOf: [{ anyOf: [color, string] }, integer] } }, undefined, openapi);
  const forward = diffWire(closed, open, true).changes;
  expect(forward).toMatchObject([
    { kind: 'request-body-changed', classification: 'additive', keyword: 'oneOf' },
    { kind: 'response-body-changed', classification: 'breaking', keyword: 'oneOf' },
  ]);
  expect(forward.map((entry) => [entry.oldPointer, entry.newPointer])).toEqual([
    [undefined, requestSchema + '/properties/color/oneOf'],
    [undefined, responseSchema + '/properties/color/oneOf'],
  ]);
  const reverse = diffWire(open, closed, true).changes;
  expect(reverse).toMatchObject([
    { kind: 'request-body-changed', classification: 'breaking', keyword: 'oneOf' },
    { kind: 'response-body-changed', classification: 'additive', keyword: 'oneOf' },
  ]);
  expect(reverse.map((entry) => [entry.oldPointer, entry.newPointer])).toEqual([
    [requestSchema + '/properties/color/oneOf', undefined],
    [responseSchema + '/properties/color/oneOf', undefined],
  ]);
});

it.each(versions)('reports mixed wrappers three levels deep at the use site (OpenAPI %s)', async (openapi) => {
  const closed = await pets({ color }, undefined, openapi);
  const alone = await pets(
    { color: { oneOf: [{ anyOf: [{ allOf: [color] }, string] }, integer] } },
    undefined,
    openapi,
  );
  expect(
    diffWire(closed, alone, true).changes.map((entry) => [entry.keyword, entry.oldPointer, entry.newPointer]),
  ).toEqual([
    ['oneOf', undefined, requestSchema + '/properties/color/oneOf'],
    ['oneOf', undefined, responseSchema + '/properties/color/oneOf'],
  ]);
  const beside = await pets(
    { color: { anyOf: [{ oneOf: [{ anyOf: [color, string] }, integer] }, { type: 'boolean' }] }, name: string },
    undefined,
    openapi,
  );
  for (const [a, b] of [
    [closed, beside],
    [beside, closed],
  ]) {
    const changes = diffWire(a, b, true).changes;
    expect(changes.map((entry) => entry.keyword).sort()).toEqual([
      'anyOf',
      'anyOf',
      'properties',
      'properties',
      'required',
      'required',
    ]);
    for (const change of changes) expect(change.newPointer ?? change.oldPointer).not.toContain('/components/');
  }
});

it.each(versions)('compares nested wrappers of two references in one body (OpenAPI %s)', async (openapi) => {
  // A new required field keeps the body changed when a wrapper is equivalent.
  const closed = await pets({ color, size: nullable(openapi, 'oneOf', [size]) }, undefined, openapi);
  const open = await pets(
    {
      color: nullable(openapi, 'oneOf', [{ anyOf: [color, string] }]),
      size: nullable(openapi, 'anyOf', [size, string]),
    },
    undefined,
    openapi,
  );
  const wrapped = await pets({ color: { allOf: [{ anyOf: [color, string] }] }, name: string }, undefined, openapi);
  const plain = await pets({ color }, undefined, openapi);
  for (const [a, b] of [
    [closed, open],
    [open, closed],
    [plain, wrapped],
    [wrapped, plain],
  ]) {
    const report = diffWire(a, b, true);
    expect(new Set(report.changes.map((entry) => entry.kind))).toEqual(
      new Set(diffWire(a, b).changes.map((entry) => entry.kind)),
    );
    for (const change of report.changes) expect(change.newPointer ?? change.oldPointer).not.toContain('/components/');
  }
  const response = (changes: ReturnType<typeof diffWire>['changes']) =>
    changes
      .filter((entry) => entry.kind === 'response-body-changed')
      .map((entry) => entry.newPointer ?? entry.oldPointer);
  // A nullable enum that only opens is no change alone (#1049), and an
  // equivalent rewrite gets no entry beside a real edit (#1029). Thus only
  // the wrapper of `color`, which adds `null`, is in the report.
  const pointers = response(diffWire(closed, open, true).changes);
  expect(pointers).toContain(responseSchema + '/properties/color/oneOf');
  expect(pointers.filter((pointer) => pointer?.includes('/properties/size/'))).toEqual([]);
  // A member of a second type is a real change of the second reference.
  const wider = await pets(
    {
      color: nullable(openapi, 'oneOf', [{ anyOf: [color, string] }]),
      size: nullable(openapi, 'anyOf', [size, integer]),
    },
    undefined,
    openapi,
  );
  const both = response(diffWire(closed, wider, true).changes);
  expect(both).toContain(responseSchema + '/properties/color/oneOf');
  expect(both).toContain(responseSchema + '/properties/size/oneOf');
  expect(both).toContain(responseSchema + '/properties/size/anyOf');
  expect(both.filter((pointer) => pointer?.includes('/components/'))).toEqual([]);
});

it.each(versions.flatMap((openapi) => [1, 2].map((depth) => [openapi, depth] as const)))(
  'adds no entry for a reference inside nested allOf lists (OpenAPI %s, %i more)',
  async (openapi, depth) => {
    let wrapper: object = { allOf: [color] };
    for (let i = 0; i < depth; i++) wrapper = { allOf: [wrapper] };
    const plain = await pets({ color }, undefined, openapi);
    expect(diffWire(plain, await pets({ color: wrapper }, undefined, openapi), true).changes).toEqual([]);
    const named = await pets({ color: wrapper, name: string }, undefined, openapi);
    expect(
      diffWire(plain, named, true).changes.map((entry) => [entry.classification, entry.keyword, entry.newPointer]),
    ).toEqual([
      ['breaking', 'required', requestSchema + '/required/1'],
      ['breaking', 'properties', requestSchema + '/properties/name'],
      ['additive', 'required', responseSchema + '/required/1'],
      ['additive', 'properties', responseSchema + '/properties/name'],
    ]);
    expect(
      diffWire(named, plain, true).changes.map((entry) => [entry.classification, entry.keyword, entry.oldPointer]),
    ).toEqual([
      ['additive', 'required', requestSchema + '/required/1'],
      ['additive', 'properties', requestSchema + '/properties/name'],
      ['breaking', 'required', responseSchema + '/required/1'],
      ['breaking', 'properties', responseSchema + '/properties/name'],
    ]);
  },
);

it('keeps a wrapper two levels deep apart from a change to its component', async () => {
  const closed = await pets({ color });
  const changed = await pets({ color: { oneOf: [{ anyOf: [color, integer] }, { type: 'boolean' }] } }, [
    'black',
    'white',
    'grey',
  ]);
  const changes = diffWire(closed, changed, true).changes.filter((entry) => entry.kind === 'response-body-changed');
  expect(changes.map((entry) => [entry.classification, entry.keyword, entry.oldPointer, entry.newPointer])).toEqual([
    ['breaking', 'enum', '/components/schemas/Color/enum', '/components/schemas/Color/enum'],
    ['breaking', 'oneOf', undefined, responseSchema + '/properties/color/oneOf'],
  ]);
});

it('finds the reference behind a component between the wrappers', async () => {
  const schemas = { Open: { anyOf: [color, string] } };
  const closed = await pets({ color });
  const open = await pets({ color: { oneOf: [{ $ref: '#/components/schemas/Open' }, integer] } });
  Object.assign(closed.doc.components.schemas, schemas);
  Object.assign(open.doc.components.schemas, schemas);
  expect(diffWire(closed, open, true).changes.map((entry) => [entry.keyword, entry.newPointer])).toEqual([
    ['oneOf', requestSchema + '/properties/color/oneOf'],
    ['oneOf', responseSchema + '/properties/color/oneOf'],
  ]);
});
