import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

/**
 * Issue #1071: the documents of the issue. `Pet` dispatches to its `allOf`
 * children. The new document adds the child `Bird` and an optional body
 * property `friend` that refers to `Bird`.
 */

const cli = resolve(import.meta.dirname, '../../src/cli/index.ts');
const string = { type: 'string' };
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const friend = '/paths/~1pets/post/requestBody/content/application~1json/schema/properties/friend';
const reason = 'The API always rejected a friend that is not a bird.';
const allow = [{ operation: 'createPet', kind: 'request-body-changed', pointer: friend, reason }];

function document(openapi: string, bird: boolean, target?: string) {
  const child = (kind: string, fields = {}) => ({
    allOf: [
      ref('Pet'),
      { type: 'object', required: ['kind'], properties: { kind: { ...string, enum: [kind] }, ...fields } },
    ],
  });
  const schemas = {
    Pet: {
      type: 'object',
      required: ['kind', 'name'],
      properties: { kind: string, name: string },
      discriminator: { propertyName: 'kind' },
    },
    Cat: child('cat'),
    ...(bird && { Bird: child('bird', { wings: string }) }),
  };
  const schema = {
    type: 'object',
    required: ['pet'],
    properties: { pet: ref('Pet'), ...(target && { friend: ref(target) }) },
  };
  const requestBody = { required: true, content: { 'application/json': { schema } } };
  const post = { operationId: 'createPet', requestBody, responses: { 204: { description: 'ok' } } };
  return { openapi, info: { title: 'Pets', version: '1.0.0' }, paths: { '/pets': { post } }, components: { schemas } };
}

let dir: string;
const write = (name: string, content: object) => {
  const file = join(dir, name + '.json');
  writeFileSync(file, JSON.stringify(content));
  return file;
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'oagen-dispatch-references-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

async function run(openapi: string, target: string | undefined, exitCode: number, rules = allow) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  log.mockClear();
  const before = write('old-' + openapi, document(openapi, false));
  const after = write(`new-${openapi}-${target}`, document(openapi, true, target));
  await expect(diffCommand({ old: before, new: after, wire: true, fileDiff: { allow: rules } })).rejects.toMatchObject({
    exitCode,
  });
  expect(log).toHaveBeenCalledTimes(1);
  return JSON.parse(log.mock.calls[0][0]);
}

const bird = { classification: 'additive', keyword: 'schemas', newPointer: '/components/schemas/Bird', approval: null };
const property = { classification: 'breaking', keyword: 'properties', newPointer: friend };

it.each(['3.0.3', '3.1.0'])('exits 1 with the rule for the property (#1071, OpenAPI %s)', async (openapi) => {
  const report = await run(openapi, 'Bird', 1);
  expect(report.changes).toMatchObject([bird, { ...property, approval: { index: 0, reason } }]);
  expect(report.summary).toMatchObject({ breaking: 1, additive: 1, approvedBreaking: 1, unapprovedBreaking: 0 });
  // The reference does not change the entry of the child.
  expect((await run(openapi, 'Cat', 1)).changes).toEqual(report.changes);
  expect((await run(openapi, undefined, 1, [])).changes).toMatchObject([bird]);
});

it('exits 2 for the property without its rule', async () => {
  const report = await run('3.1.0', 'Bird', 2, []);
  expect(report.changes).toMatchObject([bird, { ...property, approval: null }]);
  expect(report.summary).toMatchObject({ breaking: 1, additive: 1, approvedBreaking: 0, unapprovedBreaking: 1 });
});

it('reads the rule from diff.allow of oagen.config.ts', () => {
  const config = join(dir, 'oagen.config.ts');
  writeFileSync(config, `export default ${JSON.stringify({ diff: { allow } })};\n`);
  const before = write('old', document('3.1.0', false));
  const after = write('new', document('3.1.0', true, 'Bird'));
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', cli, 'diff', '--old', before, '--new', after, '--config', config],
    { encoding: 'utf8' },
  );
  expect(result.stderr).toBe('');
  expect(result.status).toBe(1);
  const entries = JSON.parse(result.stdout).changes.map((change: Record<string, unknown>) => ({
    classification: change.classification,
    keyword: change.keyword,
    newPointer: change.newPointer,
    approved: change.approval !== null,
  }));
  expect(entries).toEqual([
    { classification: 'additive', keyword: 'schemas', newPointer: '/components/schemas/Bird', approved: false },
    { classification: 'breaking', keyword: 'properties', newPointer: friend, approved: true },
  ]);
});
