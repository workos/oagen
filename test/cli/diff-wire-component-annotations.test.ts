import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

type Doc = Record<string, unknown>;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oagen-j26-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** `GET /pets` and `POST /pets` refer to the component `Pet`. With `value`,
 * `Pet` has a default, and the two operations return `Pet` only. */
function pets(openapi: string, shared: string, own: string, value?: string) {
  const schema = { $ref: '#/components/schemas/Pet' };
  const content = { 'application/json': { schema } };
  const get = { operationId: 'listPets', description: own, responses: { 200: { description: 'ok', content } } };
  const post = {
    operationId: 'createPet',
    description: own,
    ...(!value && { requestBody: { required: true, content } }),
    responses: { 201: { description: 'ok', content } },
  };
  const Pet = { type: 'string', description: shared, ...(value && { default: value }) };
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: { '/pets': { get, post } },
    components: { schemas: { Pet } },
  };
}

async function diff(old: Doc, next: Doc, code: number) {
  function file(name: string, contents: Doc) {
    const path = join(dir, name + '.json');
    writeFileSync(path, JSON.stringify(contents));
    return path;
  }
  const log = vi.mocked(console.log);
  log.mockClear();
  await expect(diffCommand({ old: file('old', old), new: file('new', next), wire: true })).rejects.toMatchObject({
    exitCode: code,
  });
  expect(log).toHaveBeenCalledOnce();
  return JSON.parse(log.mock.calls[0][0]);
}

const entry = (keyword: string, pointer: string, operation?: string) => ({
  kind: 'documentation-changed',
  ...(operation && { operation }),
  classification: 'documentation',
  keyword,
  oldPointer: pointer,
  newPointer: pointer,
});
const text = '/components/schemas/Pet/description';

describe.each(['3.1.0', '3.0.3'])('oagen diff with a new text of a shared component (%s)', (openapi) => {
  it('exits 0 and lists the text one time, with no operation', async () => {
    const report = await diff(pets(openapi, 'a', 'a'), pets(openapi, 'b', 'b'), 0);
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 3 });
    expect(report.changes).toMatchObject([
      entry('description', '/paths/~1pets/get/description', 'GET /pets'),
      entry('description', '/paths/~1pets/post/description', 'POST /pets'),
      entry('description', text),
    ]);
    expect(report.changes).toHaveLength(3);
    expect(report.changes[2]).not.toHaveProperty('operation');
  });

  it('lists the text one time when no operation has an edit', async () => {
    const report = await diff(pets(openapi, 'a', 'a'), pets(openapi, 'b', 'a'), 0);
    expect(report.summary).toMatchObject({ documentation: 1 });
    expect(report.changes).toMatchObject([entry('description', text)]);
    expect(report.changes).toHaveLength(1);
  });

  // The entry of the document lists no default. Each operation that
  // returns the component thus has its own entry for the default.
  it('lists a new default of the component for each operation that returns it', async () => {
    const report = await diff(pets(openapi, 'a', 'a', 'a'), pets(openapi, 'b', 'a', 'b'), 0);
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 3 });
    expect(report.changes).toMatchObject([
      entry('default', '/components/schemas/Pet/default', 'GET /pets'),
      entry('default', '/components/schemas/Pet/default', 'POST /pets'),
      entry('description', text),
    ]);
    expect(report.changes).toHaveLength(3);
  });
});
