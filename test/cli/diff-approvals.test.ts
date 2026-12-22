import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffCommand } from '../../src/cli/diff.js';
import { diffSpecs } from '../../src/differ/diff.js';
import type { DiffApproval, DiffConfig, DiffReport } from '../../src/differ/types.js';
import { parseSpec } from '../../src/parser/parse.js';

/**
 * Issue #754: `oagen diff` exits `2` for each breaking change, and
 * `oagen.config.ts` had no way to say that one is accepted. The `diff`
 * section lists the accepted changes (`diff.allow`).
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(__dirname, '../../src/cli/index.ts');

/** `POST /pets` (`createPet`) that takes `NewPet` and answers `status` with `Pet`: the documents of the issue. */
const document = (status: string, parameters: unknown[] = []) => ({
  openapi: '3.1.0',
  info: { title: 'Pets', version: '1.0.0' },
  paths: {
    '/pets': {
      post: {
        operationId: 'createPet',
        parameters,
        requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/NewPet' } } } },
        responses: {
          [status]: {
            description: 'ok',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      NewPet: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      Pet: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, name: { type: 'string' } } },
    },
  },
});

const issueEntry: DiffApproval = {
  kind: 'operation-modified',
  operationName: 'createPet',
  serviceName: 'Pets',
  reason: 'The API has always answered 201; the document said 200.',
};

let dir: string;
let oldPath: string;
let newPath: string;
/** The new document with a required query parameter: a second breaking part of the same operation. */
let laterPath: string;
/** The new document with an optional query parameter: an additive change. */
let additivePath: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'oagen-754-cli-'));
  const write = (name: string, value: unknown): string => {
    const path = join(dir, name);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
    return path;
  };
  oldPath = write('old.json', document('200'));
  newPath = write('new.json', document('201'));
  const owner = (required: boolean) => [{ name: 'owner', in: 'query', required, schema: { type: 'string' } }];
  laterPath = write('later.json', document('201', owner(true)));
  additivePath = write('additive.json', document('201', owner(false)));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The CLI's versioned shape for this one unreviewed breaking change (#948). */
function unreviewed(report: DiffReport) {
  return JSON.stringify(
    {
      reportVersion: 1,
      ...report,
      changes: report.changes.map((change) => ({ ...change, approval: null })),
      summary: { ...report.summary, renamed: 0, approvedBreaking: 0, unapprovedBreaking: 1 },
      approvals: null,
    },
    null,
    2,
  );
}

describe('diffCommand — approvals (#754)', () => {
  afterEach(() => vi.restoreAllMocks());

  /** Runs the command and gives what it printed on stdout, its exit code and what it leaves for stderr. */
  async function run(
    oldSpec: string,
    newSpec: string,
    diff?: unknown,
  ): Promise<{ stdout: string; exitCode: number; stderr: string }> {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const thrown: any = await diffCommand({
      old: oldSpec,
      new: newSpec,
      ...(diff !== undefined ? { diff: diff as DiffConfig } : {}),
    }).catch((caught) => caught);
    // The report is the one thing printed; the explanation travels on the error, which the CLI prints on stderr.
    expect(log).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    const stdout = log.mock.calls[0][0] as string;
    log.mockRestore();
    error.mockRestore();
    return { stdout, exitCode: thrown.exitCode, stderr: thrown.message };
  }

  it('prints the same report and exits 2, as before, without a diff section', async () => {
    const report = diffSpecs(await parseSpec(oldPath), await parseSpec(newPath));
    const expected = { stdout: unreviewed(report), exitCode: 2, stderr: '' };
    expect(await run(oldPath, newPath)).toEqual(expected);
    // A section without a list changes nothing.
    expect(await run(oldPath, newPath, {})).toEqual(expected);
    expect(await run(oldPath, newPath, { allow: undefined })).toEqual(expected);
    expect(JSON.stringify(report)).not.toContain('approv');
  });

  it('exits 1 when the entry of the issue approves the breaking change', async () => {
    const { stdout, exitCode, stderr } = await run(oldPath, newPath, { allow: [issueEntry] });
    expect(exitCode).toBe(1);
    expect(stderr).toBe('');
    const report = JSON.parse(stdout);
    expect(report.summary).toEqual({
      added: 0,
      removed: 0,
      renamed: 0,
      modified: 1,
      breaking: 1,
      additive: 0,
      behaviorChanges: 0,
      approvedBreaking: 1,
      unapprovedBreaking: 0,
    });
    expect(report.changes[0].classification).toBe('breaking');
    expect(report.changes[0].approval).toEqual({
      approved: true,
      entry: { kind: 'operation-modified', serviceName: 'Pets', operationName: 'createPet' },
      parts: [
        {
          part: { responseStatusCodeChanged: true },
          approved: true,
          approvedBy: [{ index: 0, reason: issueEntry.reason }],
        },
      ],
    });
    expect(report.approvals).toEqual({ unmatched: [], invalid: [], inactive: [] });
  });

  it('exits 2 and says which part is open when a later change is not covered', async () => {
    const narrowed = { ...issueEntry, responseStatusCodeChanged: true };
    const { stdout, exitCode, stderr } = await run(oldPath, laterPath, { allow: [narrowed] });
    expect(exitCode).toBe(2);
    expect(stderr).toBe(
      [
        '1 breaking change is not approved:',
        '  operation-modified serviceName="Pets" operationName="createPet"',
        '    not approved: {"paramChanges":[{"kind":"param-added","paramName":"owner","paramLocation":"query"}]}',
      ].join('\n'),
    );
    const report = JSON.parse(stdout);
    expect(report.summary).toMatchObject({ breaking: 1, approvedBreaking: 0, unapprovedBreaking: 1 });
    expect(report.changes[0].approval.parts.map((part: { approved: boolean }) => part.approved)).toEqual([true, false]);
    // The entry without a part covers the two parts.
    expect((await run(oldPath, laterPath, { allow: [issueEntry] })).exitCode).toBe(1);
  });

  it('exits 2 with an empty list, and prints what an entry must name', async () => {
    const { stdout, exitCode, stderr } = await run(oldPath, newPath, { allow: [] });
    expect(exitCode).toBe(2);
    expect(stderr).toContain('1 breaking change is not approved:');
    expect(JSON.parse(stdout).changes[0].approval).toEqual({
      approved: false,
      entry: { kind: 'operation-modified', serviceName: 'Pets', operationName: 'createPet' },
      parts: [{ part: { responseStatusCodeChanged: true }, approved: false, approvedBy: [] }],
    });
  });

  it('exits 2 for an entry that approves nothing, where the run had exit 0 or 1', async () => {
    // No change at all: the entry is stale.
    const same = await run(oldPath, oldPath, { allow: [issueEntry] });
    expect(same.exitCode).toBe(2);
    expect(same.stderr).toBe(
      [
        'diff.allow has entries that approve nothing:',
        '  diff.allow[0] (operation-modified serviceName="Pets" operationName="createPet"): The report has no such change.',
      ].join('\n'),
    );
    expect(JSON.parse(same.stdout).approvals.unmatched).toHaveLength(1);
    expect((await run(oldPath, oldPath)).exitCode).toBe(0);

    // An additive change of the same operation: the entry is still stale.
    const additive = await run(newPath, additivePath, { allow: [issueEntry] });
    expect(additive.exitCode).toBe(2);
    expect(additive.stderr).toContain('The change is not breaking.');
    expect((await run(newPath, additivePath)).exitCode).toBe(1);
    expect((await run(newPath, additivePath, { allow: [] })).exitCode).toBe(1);
  });

  it('exits 2 for an entry that is not valid, and approves nothing with it', async () => {
    const { stdout, exitCode, stderr } = await run(oldPath, newPath, { allow: [{ ...issueEntry, reason: '' }] });
    expect(exitCode).toBe(2);
    expect(stderr).toBe(
      [
        '1 breaking change is not approved:',
        '  operation-modified serviceName="Pets" operationName="createPet"',
        '    not approved: {"responseStatusCodeChanged":true}',
        'The `diff` section is not valid:',
        '  diff.allow[0]: `reason` must not be blank.',
      ].join('\n'),
    );
    expect(JSON.parse(stdout).approvals.invalid).toEqual([
      { index: 0, errors: ['diff.allow[0]: `reason` must not be blank.'] },
    ]);
    // Also where there is no change: a list that is not valid never passes.
    expect((await run(oldPath, oldPath, { allow: [null] })).exitCode).toBe(2);
    expect((await run(oldPath, oldPath, null)).exitCode).toBe(2);
    expect((await run(oldPath, oldPath, { alow: [] })).exitCode).toBe(2);
  });

  it('keeps a record with approved: false without its effect', async () => {
    const record = { ...issueEntry, approved: false };
    expect((await run(oldPath, newPath, { allow: [record] })).exitCode).toBe(2);
    const same = await run(oldPath, oldPath, { allow: [record] });
    expect(same.exitCode).toBe(0);
    expect(same.stderr).toBe('');
    expect(JSON.parse(same.stdout).approvals).toEqual({ unmatched: [], invalid: [], inactive: [0] });
  });

  it('applies an entry only to the versions it names', async () => {
    const pinned = { ...issueEntry, oldVersion: '1.0.0', newVersion: '1.0.0' };
    expect((await run(oldPath, newPath, { allow: [pinned] })).exitCode).toBe(1);
    const other = await run(oldPath, newPath, { allow: [{ ...pinned, newVersion: '2.0.0' }] });
    expect(other.exitCode).toBe(2);
    expect(other.stderr).toContain('The entry applies to the new version "2.0.0"; the new document is "1.0.0".');
  });
});

describe('oagen diff --sdk --config — approvals (#754)', () => {
  function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((done) => {
      execFile(
        'node',
        ['--import', 'tsx', CLI, ...args],
        { env: { ...process.env, OPENAPI_SPEC_PATH: undefined, DOTENV_CONFIG_PATH: '/dev/null' } },
        (error, stdout, stderr) => {
          done({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout, stderr });
        },
      );
    });
  }

  const config = (name: string, value: unknown): string => {
    const path = join(dir, name);
    writeFileSync(path, `export default ${JSON.stringify(value)};\n`);
    return path;
  };

  // One run of the CLI for each test: a run takes seconds on a loaded machine.
  const diff = (configPath: string, oldSpec = oldPath, newSpec = newPath) =>
    cli(['diff', '--sdk', '--old', oldSpec, '--new', newSpec, '--config', configPath]);
  it.each([{ flags: [] }, { flags: ['--wire'] }, { flags: ['--sdk'] }])(
    'explains how to migrate old SDK approvals with $flags',
    async ({ flags }) => {
      const file = config('legacy.config.mjs', { diff: { allow: [issueEntry] } });
      const result = await cli(['diff', ...flags, '--old', oldPath, '--new', newPath, '--config', file]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('move them to diff.sdkAllow');
      expect(JSON.parse(result.stdout).summary.approvedBreaking).toBe(0);
    },
  );

  /** The CLI adds locations to the unapproved IR report (#941). */
  const plain = async () => {
    const report = diffSpecs(await parseSpec(oldPath), await parseSpec(newPath));
    Object.assign(report.changes[0], {
      oldPointer: '/paths/~1pets/post',
      newPointer: '/paths/~1pets/post',
      responsePointers: {
        oldPointer: '/paths/~1pets/post/responses/200',
        newPointer: '/paths/~1pets/post/responses/201',
      },
    });
    return { code: 2, stdout: `${unreviewed(report)}\n`, stderr: '' };
  };

  it('prints the same bytes and exits 2, as before, with a config that has no diff section', async () => {
    expect(await diff(config('none.config.mjs', {}))).toEqual(await plain());
  });

  it('prints the same bytes and exits 2, as before, with a diff section that has no list', async () => {
    expect(await diff(config('section.config.mjs', { diff: {} }))).toEqual(await plain());
  });

  it('reads diff.sdkAllow from the config file: exit 1 with the entry of the issue', async () => {
    const allowed = await diff(config('allow.config.mjs', { diff: { sdkAllow: [issueEntry] } }));
    expect(allowed.code).toBe(1);
    expect(allowed.stderr).toBe('');
    expect(JSON.parse(allowed.stdout).changes[0].approval.approved).toBe(true);
  });

  it('refuses a key that a config module sets to undefined, so the entry does not cover more than it says', async () => {
    // A config module, not JSON: JSON has no `undefined`. The list of parts
    // is computed from nothing, and the version comes from a variable that
    // is not set. Read as keys left out, the two entries would approve the
    // full change for each version.
    const path = join(dir, 'undefined.config.mjs');
    writeFileSync(
      path,
      [
        'const parts = [];',
        'const entry = {',
        "  kind: 'operation-modified',",
        "  serviceName: 'Pets',",
        "  operationName: 'createPet',",
        "  reason: 'The API has always answered 201; the document said 200.',",
        '};',
        'export default {',
        '  diff: {',
        '    sdkAllow: [',
        '      { ...entry, paramChanges: parts.length > 0 ? parts : undefined },',
        '      { ...entry, newVersion: process.env.OAGEN_TEST_RELEASE_THAT_IS_NOT_SET },',
        '    ],',
        '  },',
        '};',
        '',
      ].join('\n'),
    );
    const result = await diff(path, oldPath, laterPath);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      [
        '1 breaking change is not approved:',
        '  operation-modified serviceName="Pets" operationName="createPet"',
        '    not approved: {"responseStatusCodeChanged":true}',
        '    not approved: {"paramChanges":[{"kind":"param-added","paramName":"owner","paramLocation":"query"}]}',
        'The `diff` section is not valid:',
        '  diff.sdkAllow[0]: `paramChanges` is `undefined`. Give it a value, or leave the key out.',
        '  diff.sdkAllow[1]: `newVersion` is `undefined`. Give it a value, or leave the key out.',
        '',
      ].join('\n'),
    );
    const report = JSON.parse(result.stdout);
    expect(report.summary).toMatchObject({ breaking: 1, approvedBreaking: 0, unapprovedBreaking: 1 });
  });

  it('prints the report on stdout and the reason for exit 2 on stderr', async () => {
    const stale = await diff(
      config('stale.config.mjs', {
        diff: { sdkAllow: [issueEntry, { kind: 'model-added', name: 'Pet', reason: 'r' }] },
      }),
      oldPath,
      oldPath,
    );
    expect(stale.code).toBe(2);
    expect(stale.stderr).toBe(
      [
        'diff.sdkAllow has entries that approve nothing:',
        '  diff.sdkAllow[0] (operation-modified serviceName="Pets" operationName="createPet"): The report has no such change.',
        'The `diff` section is not valid:',
        '  diff.sdkAllow[1]: a `model-added` change is never breaking, so there is nothing to approve.',
        '',
      ].join('\n'),
    );
    const report = JSON.parse(stale.stdout);
    expect(report.changes).toEqual([]);
    expect(report.approvals.unmatched).toHaveLength(1);
    expect(report.approvals.invalid).toHaveLength(1);
  });

  it('reads a diff section that is not an object as a section that is not valid, not as no section', async () => {
    const broken = await diff(config('broken.config.mjs', { diff: null }), oldPath, oldPath);
    expect(broken.code).toBe(2);
    expect(broken.stderr).toBe('The `diff` section is not valid:\n  `diff` must be an object, not null.\n');
  });
});
