import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

/**
 * Issue #1069: the documents of the issue. The body property `owner` moves
 * into `allOf: [<the same object>]` and its `id` gets `maxLength: 9`, or the
 * type list of `nick` becomes `anyOf` with the limit on the string branch.
 */

const cli = resolve(import.meta.dirname, '../../src/cli/index.ts');
const operation = 'POST /pets';
const kind = 'request-body-changed';
const root = '/paths/~1pets/post/requestBody/content/application~1json/schema/properties';
const reason = 'No id is longer than nine characters.';
const string = { type: 'string' };
const owner = (limits = {}) => ({ type: 'object', required: ['id'], properties: { id: { ...string, ...limits } } });

function document(openapi: string, properties: Record<string, unknown>) {
  const schema = { type: 'object', required: Object.keys(properties).slice(0, 1), properties };
  const requestBody = { required: true, content: { 'application/json': { schema } } };
  const post = { operationId: 'createPet', requestBody, responses: { 204: { description: 'ok' } } };
  return { openapi, info: { title: 'Pets', version: '1.0.0' }, paths: { '/pets': { post } } };
}

let dir: string;
let files = 0;
const write = (content: object) => {
  const file = join(dir, `spec-${files++}.json`);
  writeFileSync(file, JSON.stringify(content));
  return file;
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'oagen-moved-schemas-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

async function run(before: object, after: object, exitCode: number, pointers?: string[]) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  log.mockClear();
  const allow = pointers?.map((pointer) => ({ operation: 'createPet', kind, pointer, reason }));
  await expect(
    diffCommand({ old: write(before), new: write(after), wire: true, fileDiff: allow && { allow } }),
  ).rejects.toMatchObject({ exitCode });
  expect(log).toHaveBeenCalledTimes(1);
  return JSON.parse(log.mock.calls[0][0]);
}

it.each(['3.0.3', '3.1.0'])(
  'approves the limit inside a schema moved into allOf (#1069, OpenAPI %s)',
  async (openapi) => {
    const before = document(openapi, { owner: owner() });
    const after = document(openapi, { owner: { allOf: [owner({ maxLength: 9 })] } });
    const limit = root + '/owner/allOf/0/properties/id/maxLength';
    const entry = { kind, operation, classification: 'breaking', keyword: 'maxLength', newPointer: limit };
    const report = await run(before, after, 2);
    expect(report.changes).toEqual([{ ...entry, approval: null }]);
    expect(report.summary).toMatchObject({ breaking: 1, additive: 0, approvedBreaking: 0, unapprovedBreaking: 1 });
    const approved = await run(before, after, 1, [limit]);
    expect(approved.changes).toEqual([{ ...entry, approval: { index: 0, reason } }]);
    expect(approved.summary).toMatchObject({ breaking: 1, additive: 0, approvedBreaking: 1, unapprovedBreaking: 0 });
    // The opposite direction removes the limit, and that is additive.
    const back = await run(after, before, 1);
    expect(back.changes).toEqual([
      { kind, operation, classification: 'additive', keyword: 'maxLength', oldPointer: limit, approval: null },
    ]);
    // The move alone is no change, and a limit on another property keeps its own entry.
    expect((await run(before, document(openapi, { owner: { allOf: [owner()] } }), 0)).changes).toEqual([]);
    const tag = root + '/tag/maxLength';
    const beside = await run(
      document(openapi, { owner: owner(), tag: string }),
      document(openapi, { owner: { allOf: [owner()] }, tag: { ...string, maxLength: 9 } }),
      1,
      [tag],
    );
    expect(beside.changes).toMatchObject([{ keyword: 'maxLength', newPointer: tag, approval: { index: 0 } }]);
  },
);

it.each([
  ['3.1.0', { type: ['string', 'null'] }, { anyOf: [{ ...string, maxLength: 9 }, { type: 'null' }] }],
  ['3.0.3', { ...string, nullable: true }, { anyOf: [{ ...string, maxLength: 9 }], nullable: true }],
])('approves the limit inside a type list that becomes anyOf (#1069, OpenAPI %s)', async (openapi, list, union) => {
  const before = document(openapi, { nick: list });
  const after = document(openapi, { nick: union });
  const limit = root + '/nick/anyOf/0/maxLength';
  const entry = { kind, operation, classification: 'breaking', keyword: 'maxLength', newPointer: limit };
  expect((await run(before, after, 2)).changes).toEqual([{ ...entry, approval: null }]);
  expect((await run(before, after, 1, [limit])).changes).toEqual([{ ...entry, approval: { index: 0, reason } }]);
});

it('fails for a rule that names the limit when the move is a change itself', async () => {
  // `additionalProperties` does not read the properties of an allOf member.
  const before = document('3.1.0', { owner: owner() });
  const after = document('3.1.0', { owner: { allOf: [owner({ maxLength: 9 })], additionalProperties: false } });
  const report = await run(before, after, 2, [root + '/owner/allOf/0/properties/id/maxLength']);
  expect(report.approvals).toEqual({ invalid: [], unmatched: [0] });
  expect(report.changes.map((change: { newPointer?: string }) => change.newPointer)).toContain(root + '/owner/allOf/0');
  expect(report.summary).toMatchObject({ breaking: 3, approvedBreaking: 0, unapprovedBreaking: 3 });
});

it.each(['3.0.3', '3.1.0'])('gives no entry for a description inside a moved schema (OpenAPI %s)', async (openapi) => {
  // A known limit, as before #1069: the documentation verdict pairs a
  // declaration with the same key of the other document only. Thus it does
  // not read the new `allOf` member, and the new description has no entry.
  const before = document(openapi, { owner: owner() });
  const described = document(openapi, { owner: { allOf: [owner({ description: 'The id.' })] } });
  for (const [first, second] of [
    [before, described],
    [described, before],
  ]) {
    const report = await run(first, second, 0);
    expect(report.changes).toEqual([]);
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 0 });
  }
  // Beside a limit inside the member, the report has the entry of the limit only.
  const limited = document(openapi, { owner: { allOf: [owner({ description: 'The id.', maxLength: 9 })] } });
  const limit = root + '/owner/allOf/0/properties/id/maxLength';
  const report = await run(before, limited, 1, [limit]);
  expect(report.changes).toEqual([
    {
      kind,
      operation,
      classification: 'breaking',
      keyword: 'maxLength',
      newPointer: limit,
      approval: { index: 0, reason },
    },
  ]);
  expect(report.summary).toMatchObject({ breaking: 1, additive: 0, documentation: 0, approvedBreaking: 1 });
});

it('reads the rule from diff.allow of oagen.config.ts', () => {
  const limit = root + '/owner/allOf/0/properties/id/maxLength';
  const config = join(dir, 'oagen.config.ts');
  const allow = [{ operation: 'createPet', kind, pointer: limit, reason }];
  writeFileSync(config, `export default ${JSON.stringify({ diff: { allow } })};\n`);
  const before = write(document('3.1.0', { owner: owner() }));
  const after = write(document('3.1.0', { owner: { allOf: [owner({ maxLength: 9 })] } }));
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', cli, 'diff', '--old', before, '--new', after, '--config', config],
    { encoding: 'utf8' },
  );
  expect(result.stderr).toBe('');
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).changes).toEqual([
    {
      kind,
      operation,
      classification: 'breaking',
      keyword: 'maxLength',
      newPointer: limit,
      approval: { index: 0, reason },
    },
  ]);
});
