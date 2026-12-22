import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';
import { hasDiffApprovals } from '../../src/differ/approvals.js';

const pet = { type: 'object', properties: { name: { type: 'string' } } };

describe('oagen diff JSON format (#948)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oagen-report-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function file(version: string, schemas: object) {
    const path = join(dir, version + '.json');
    writeFileSync(
      path,
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Pets', version },
        paths: {},
        components: { schemas },
      }),
    );
    return path;
  }

  async function run(opts: Parameters<typeof diffCommand>[0], exitCode: number) {
    const log = vi.mocked(console.log);
    log.mockClear();
    await expect(diffCommand({ sourcePointers: true, ...opts })).rejects.toMatchObject({ exitCode });
    expect(log).toHaveBeenCalledOnce();
    return JSON.parse(log.mock.calls[0][0]);
  }

  it('versions even an empty comparison in both modes', async () => {
    const old = file('3', { Pet: pet });
    const next = file('4', { Pet: pet });
    const opts = { old, new: next };
    const common = { reportVersion: 1, oldVersion: '3', newVersion: '4', changes: [] };
    const sdk = await run(opts, 0);
    expect(sdk).toEqual({
      ...common,
      behaviorChanges: [],
      approvals: null,
      summary: {
        added: 0,
        removed: 0,
        modified: 0,
        renamed: 0,
        breaking: 0,
        additive: 0,
        behaviorChanges: 0,
        approvedBreaking: 0,
        unapprovedBreaking: 0,
      },
    });
    expect(hasDiffApprovals(sdk)).toBe(false);
    expect(await run({ ...opts, wire: true }, 0)).toEqual({
      ...common,
      mode: 'wire',
      reportVersion: 2,
      approvals: null,
      summary: { breaking: 0, additive: 0, documentation: 0, approvedBreaking: 0, unapprovedBreaking: 0 },
    });
  });

  it('includes empty variant changes and distinguishes an empty allow list from no list', async () => {
    const old = file('1', { Pet: pet });
    const next = file('2', { Pet: { ...pet, description: 'Companion' } });
    const report = await run({ old, new: next, diff: { allow: [] } }, 1);
    expect(report).toMatchObject({
      reportVersion: 1,
      approvals: { unmatched: [], invalid: [], inactive: [] },
      changes: [{ kind: 'model-modified', variantChanges: [], approval: null }],
      summary: { renamed: 0, approvedBreaking: 0, unapprovedBreaking: 0 },
    });
    expect(hasDiffApprovals(report)).toBe(true);
  });

  it('preserves non-empty variants and rename counts', async () => {
    const union = (types: string[]) => ({ oneOf: types.map((type) => ({ type })) });
    const owner = (name: string) => ({
      type: 'object',
      properties: { pet: { $ref: '#/components/schemas/' + name } },
    });
    const old = file('1', { Pet: pet, Owner: owner('Pet'), Id: union(['string', 'integer']) });
    const next = file('2', { Animal: pet, Owner: owner('Animal'), Id: union(['string', 'integer', 'boolean']) });
    const report = await run({ old, new: next }, 2);
    expect(report.summary).toMatchObject({ renamed: 1, approvedBreaking: 0, unapprovedBreaking: 1 });
    expect(report.changes).toContainEqual(
      expect.objectContaining({
        kind: 'model-modified',
        variantChanges: [expect.objectContaining({ kind: 'variant-added' })],
      }),
    );
  });
});
