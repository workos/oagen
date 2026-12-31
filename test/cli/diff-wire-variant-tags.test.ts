import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';
import type { DiffConfig } from '../../src/differ/types.js';

const operation = 'POST /pets';
const kind = 'request-body-changed';
const root = '/paths/~1pets/post/requestBody/content/application~1json/schema';
const string = { type: 'string' };

afterEach(() => vi.restoreAllMocks());

async function run(before: object, after: object, exitCode: number, diff?: DiffConfig) {
  const dir = mkdtempSync(join(tmpdir(), 'oagen-wire-tags-'));
  function write(name: string, content: object) {
    const file = join(dir, name + '.json');
    writeFileSync(file, JSON.stringify(content));
    return file;
  }
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  log.mockClear();
  try {
    await expect(
      diffCommand({ old: write('before', before), new: write('after', after), wire: true, diff }),
    ).rejects.toMatchObject({ exitCode });
    expect(log).toHaveBeenCalledTimes(1);
    return JSON.parse(log.mock.calls[0][0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each([
  ['3.1.0', false],
  ['3.0.3', false],
  ['3.1.0', true],
  ['3.0.3', true],
] as const)(
  'approves the edit of a variant with its tag in allOf (#1070, OpenAPI %s, on the variant %s)',
  async (openapi, own) => {
    // The documents of the issue: each variant declares `kind` as a string,
    // and an `allOf` member requires it and gives its constant.
    const variant = (name: string, collar: boolean) => {
      const pin = openapi === '3.1.0' ? { const: name } : { enum: [name] };
      return {
        type: 'object',
        additionalProperties: false,
        required: own ? ['kind', 'name'] : ['name'],
        properties: { kind: own ? { ...string, ...pin } : string, name: string, ...(collar && { collar: string }) },
        ...(!own && { allOf: [{ required: ['kind'], properties: { kind: pin } }] }),
      };
    };
    const document = (variants: object[]) => {
      const requestBody = { required: true, content: { 'application/json': { schema: { oneOf: variants } } } };
      const post = { operationId: 'createPet', requestBody, responses: { 204: { description: 'OK' } } };
      return { openapi, info: { title: 'Pets', version: '1.0.0' }, paths: { '/pets': { post } } };
    };
    const before = document([variant('cat', true), variant('dog', true)]);
    const after = document([variant('bird', false), variant('cat', true), variant('dog', false)]);
    const pointer = root + '/oneOf/1/properties/collar';
    const report = await run(before, after, 2);
    expect(report.changes).toEqual([
      { kind, operation, classification: 'breaking', keyword: 'properties', oldPointer: pointer, approval: null },
      {
        kind,
        operation,
        classification: 'additive',
        keyword: 'oneOf',
        oldPointer: root + '/oneOf',
        newPointer: root + '/oneOf',
        approval: null,
      },
    ]);
    const reason = 'Dogs no longer wear collars.';
    const approved = await run(before, after, 1, { wireAllow: [{ operation, kind, pointer, reason }] });
    expect(approved.changes[0].approval).toEqual({ index: 0, reason });
    expect(approved.summary).toMatchObject({ breaking: 1, additive: 1, approvedBreaking: 1, unapprovedBreaking: 0 });
  },
);
