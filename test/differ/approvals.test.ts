import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffApprovalsFail, explainDiffApprovals, hasDiffApprovals } from '../../src/differ/approvals.js';
import type { DiffApproval, DiffConfig, DiffReportWithApprovals } from '../../src/differ/types.js';
import type { ApiSpec } from '../../src/ir/types.js';
import { parseSpec } from '../../src/parser/parse.js';
import { MODEL_MODIFIED, OPERATION_MODIFIED } from '../../src/differ/breaking-parts.js';
import { classifyFieldChange, classifyParamChange, classifyResponseHeaderChange } from '../../src/differ/classify.js';
import { MUTATIONS, baseSpec } from './approvals-matrix.js';

/**
 * Issue #754: `oagen diff` had no way to record that a breaking change is
 * accepted. `diff.allow` lists the accepted changes, one entry for each,
 * and `diffSpecs` applies the list when it is given.
 */

/** `diffSpecs` with a `diff` section that the type does not have to accept: the tests give it bad values too. */
const review = (oldSpec: ApiSpec, newSpec: ApiSpec, config: unknown): DiffReportWithApprovals => {
  const report = diffSpecs(oldSpec, newSpec, config as DiffConfig);
  if (!hasDiffApprovals(report)) throw new Error('the report has no approvals');
  return report;
};

/** `baseSpec` with the named edits of the matrix applied. */
const edited = (...names: string[]): ApiSpec => {
  const spec = baseSpec();
  for (const name of names) {
    const mutation = MUTATIONS.find((candidate) => candidate.name === name);
    if (!mutation) throw new Error(`no edit ${name}`);
    mutation.apply(spec);
  }
  return spec;
};

describe('diff approvals — the documents of #754', () => {
  let dir: string;
  let oldSpec: ApiSpec;
  let newSpec: ApiSpec;
  /** The new document with a second breaking part on the same operation: a required query parameter. */
  let laterSpec: ApiSpec;

  /** `POST /pets` (`createPet`) that takes `NewPet` and answers `status` with `Pet`. */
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

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'oagen-754-'));
    const write = (name: string, value: unknown): string => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    oldSpec = await parseSpec(write('old.json', document('200')));
    newSpec = await parseSpec(write('new.json', document('201')));
    laterSpec = await parseSpec(
      write(
        'later.json',
        document('201', [{ name: 'owner', in: 'query', required: true, schema: { type: 'string' } }]),
      ),
    );
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const issueEntry: DiffApproval = {
    kind: 'operation-modified',
    operationName: 'createPet',
    serviceName: 'Pets',
    reason: 'The API has always answered 201; the document said 200.',
  };

  it('does not accept a second variant of one label with the entry for the first, in a parsed document', async () => {
    // A request body that is one of two strings, each with its own pattern:
    // the parser gives a union with two `string` variants.
    const owners = (first: string, second: string) => ({
      openapi: '3.1.0',
      info: { title: 'Owners', version: '1.0.0' },
      paths: {
        '/owners': {
          post: {
            operationId: 'setOwner',
            requestBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: '#/components/schemas/OwnerRef' } } },
            },
            responses: { '204': { description: 'ok' } },
          },
        },
      },
      components: {
        schemas: {
          OwnerRef: {
            oneOf: [
              { type: 'string', pattern: first },
              { type: 'string', pattern: second },
            ],
          },
        },
      },
    });
    const parse = async (name: string, first: string, second: string): Promise<ApiSpec> => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(owners(first, second)));
      return parseSpec(path);
    };
    const day0 = await parse('owners-0.json', '^user_', '^org_');
    const day1 = await parse('owners-1.json', '^user_[a-z]+$', '^org_');
    const day2 = await parse('owners-2.json', '^user_[a-z]+$', '^org_[a-z]+$');

    // Day 1: the first pattern is tightened. The printed entry approves it.
    const open = review(day0, day1, { allow: [] });
    const change = open.changes.find((candidate) => candidate.approval)!;
    expect(change.approval).toEqual({
      approved: false,
      entry: { kind: 'model-modified', name: 'OwnerRef' },
      parts: [
        {
          part: { variantChanges: [{ kind: 'variant-constraints-changed', variant: 'string' }] },
          approved: false,
          approvedBy: [],
        },
      ],
    });
    const pasted = {
      ...change.approval!.entry,
      ...change.approval!.parts[0].part,
      reason: 'Owner ids are lower case.',
    };
    const first = review(day0, day1, { allow: [pasted] });
    expect(first.summary.unapprovedBreaking).toBe(0);
    expect(diffApprovalsFail(first)).toBe(false);

    // Day 2: the second pattern is tightened too. The same entry names one
    // entry and the report has two, so it approves nothing.
    const second = review(day0, day2, { allow: [pasted] });
    expect(second.summary).toMatchObject({ breaking: 1, approvedBreaking: 0, unapprovedBreaking: 1 });
    expect(second.changes.find((candidate) => candidate.approval)?.approval?.parts).toEqual([
      {
        part: { variantChanges: [{ kind: 'variant-constraints-changed', variant: 'string', count: 2 }] },
        approved: false,
        approvedBy: [],
      },
    ]);
    expect(explainDiffApprovals(second)).toEqual([
      '1 breaking change is not approved:',
      '  model-modified name="OwnerRef"',
      '    not approved: {"variantChanges":[{"kind":"variant-constraints-changed","variant":"string","count":2}]}',
      'diff.allow has entries that approve nothing:',
      '  diff.allow[0] (model-modified name="OwnerRef", part {"variantChanges":[{"kind":"variant-constraints-changed","variant":"string"}]}): The change has 2 such breaking entries; the entry names 1.',
    ]);
  });

  it('reports the status code move as breaking, as before, when no list is given', () => {
    const report = diffSpecs(oldSpec, newSpec);
    expect(report.summary).toEqual({ added: 0, removed: 0, modified: 1, breaking: 1, additive: 0, behaviorChanges: 0 });
    expect(report.changes[0]).toMatchObject({
      kind: 'operation-modified',
      serviceName: 'Pets',
      operationName: 'createPet',
      responseStatusCodeChanged: true,
      classification: 'breaking',
    });
    expect(report.changes[0]).not.toHaveProperty('approval');
    expect(hasDiffApprovals(report)).toBe(false);
    // A section without a list is no list.
    expect(diffSpecs(oldSpec, newSpec, {})).toEqual(report);
    expect(diffSpecs(oldSpec, newSpec, { allow: undefined })).toEqual(report);
  });

  it('says what an entry must name when the list is empty', () => {
    const report = review(oldSpec, newSpec, { allow: [] });
    expect(report.changes[0].approval).toMatchInlineSnapshot(`
      {
        "approved": false,
        "entry": {
          "kind": "operation-modified",
          "operationName": "createPet",
          "serviceName": "Pets",
        },
        "parts": [
          {
            "approved": false,
            "approvedBy": [],
            "part": {
              "responseStatusCodeChanged": true,
            },
          },
        ],
      }
    `);
    expect(report.summary).toMatchObject({ breaking: 1, approvedBreaking: 0, unapprovedBreaking: 1 });
    expect(diffApprovalsFail(report)).toBe(true);
    expect(explainDiffApprovals(report)).toMatchInlineSnapshot(`
      [
        "1 breaking change is not approved:",
        "  operation-modified serviceName="Pets" operationName="createPet"",
        "    not approved: {"responseStatusCodeChanged":true}",
      ]
    `);
  });

  it('approves the change with the entry of the issue', () => {
    const report = review(oldSpec, newSpec, { allow: [issueEntry] });
    expect(report.changes[0].classification).toBe('breaking');
    expect(report.changes[0].approval).toEqual({
      approved: true,
      entry: { kind: 'operation-modified', serviceName: 'Pets', operationName: 'createPet' },
      parts: [
        {
          part: { responseStatusCodeChanged: true },
          approved: true,
          approvedBy: [{ index: 0, reason: 'The API has always answered 201; the document said 200.' }],
        },
      ],
    });
    // The change is still counted as breaking, with the split beside it.
    expect(report.summary).toEqual({
      added: 0,
      removed: 0,
      modified: 1,
      breaking: 1,
      additive: 0,
      behaviorChanges: 0,
      approvedBreaking: 1,
      unapprovedBreaking: 0,
    });
    expect(report.approvals).toEqual({ unmatched: [], invalid: [], inactive: [] });
    expect(diffApprovalsFail(report)).toBe(false);
    expect(explainDiffApprovals(report)).toEqual([]);
    // The rest of the report is the report without approvals.
    const { approval: _approval, ...change } = report.changes[0];
    expect(change).toEqual(diffSpecs(oldSpec, newSpec).changes[0]);
  });

  it('approves the change with an entry that names the part, and prints the issue of the entry', () => {
    const narrowed: DiffApproval = { ...issueEntry, responseStatusCodeChanged: true, issue: 'API-12' };
    const report = review(oldSpec, newSpec, { allow: [narrowed] });
    expect(report.changes[0].approval?.approved).toBe(true);
    expect(report.changes[0].approval?.parts[0].approvedBy).toEqual([
      { index: 0, reason: issueEntry.reason, issue: 'API-12' },
    ]);
    expect(diffApprovalsFail(report)).toBe(false);
  });

  it('does not approve a parameter added later on the same operation with an entry for the status code', () => {
    const narrowed: DiffApproval = { ...issueEntry, responseStatusCodeChanged: true };
    const report = review(oldSpec, laterSpec, { allow: [narrowed] });
    expect(report.changes[0].approval).toEqual({
      approved: false,
      entry: { kind: 'operation-modified', serviceName: 'Pets', operationName: 'createPet' },
      parts: [
        {
          part: { responseStatusCodeChanged: true },
          approved: true,
          approvedBy: [{ index: 0, reason: issueEntry.reason }],
        },
        {
          part: { paramChanges: [{ kind: 'param-added', paramName: 'owner', paramLocation: 'query' }] },
          approved: false,
          approvedBy: [],
        },
      ],
    });
    expect(report.summary).toMatchObject({ breaking: 1, approvedBreaking: 0, unapprovedBreaking: 1 });
    expect(report.approvals.unmatched).toEqual([]);
    expect(diffApprovalsFail(report)).toBe(true);
    expect(explainDiffApprovals(report)).toEqual([
      '1 breaking change is not approved:',
      '  operation-modified serviceName="Pets" operationName="createPet"',
      '    not approved: {"paramChanges":[{"kind":"param-added","paramName":"owner","paramLocation":"query"}]}',
    ]);

    // A second entry made from the printed part approves the rest.
    const second: DiffApproval = {
      kind: 'operation-modified',
      serviceName: 'Pets',
      operationName: 'createPet',
      paramChanges: [{ kind: 'param-added', paramName: 'owner', paramLocation: 'query' }],
      reason: 'Each caller has an owner.',
    };
    const both = review(oldSpec, laterSpec, { allow: [narrowed, second] });
    expect(both.changes[0].approval?.approved).toBe(true);
    expect(diffApprovalsFail(both)).toBe(false);
    // So does one entry that names the two parts.
    const merged = review(oldSpec, laterSpec, { allow: [{ ...narrowed, paramChanges: second.paramChanges }] });
    expect(merged.changes[0].approval?.approved).toBe(true);
    expect(diffApprovalsFail(merged)).toBe(false);
  });

  it('approves each part of the change with an entry that names no part', () => {
    const report = review(oldSpec, laterSpec, { allow: [issueEntry] });
    expect(report.changes[0].approval?.approved).toBe(true);
    expect(report.changes[0].approval?.parts.map((part) => part.approved)).toEqual([true, true]);
    expect(diffApprovalsFail(report)).toBe(false);
  });

  it('lists each entry that covers a part', () => {
    const narrowed: DiffApproval = { ...issueEntry, responseStatusCodeChanged: true, reason: 'Narrow.' };
    const report = review(oldSpec, newSpec, { allow: [narrowed, issueEntry] });
    expect(report.changes[0].approval?.parts[0].approvedBy).toEqual([
      { index: 0, reason: 'Narrow.' },
      { index: 1, reason: issueEntry.reason },
    ]);
    expect(diffApprovalsFail(report)).toBe(false);
  });

  describe('an active entry must approve something', () => {
    it('fails for an entry whose change is not in the report', () => {
      const report = review(oldSpec, oldSpec, { allow: [issueEntry] });
      expect(report.changes).toEqual([]);
      expect(report.approvals.unmatched).toEqual([
        {
          index: 0,
          entry: { kind: 'operation-modified', serviceName: 'Pets', operationName: 'createPet' },
          why: 'The report has no such change.',
        },
      ]);
      expect(diffApprovalsFail(report)).toBe(true);
      expect(explainDiffApprovals(report)).toEqual([
        'diff.allow has entries that approve nothing:',
        '  diff.allow[0] (operation-modified serviceName="Pets" operationName="createPet"): The report has no such change.',
      ]);
    });

    it('fails for an entry whose change is no longer breaking', () => {
      // An optional parameter is additive, so the operation has a change and no breaking part.
      const report = review(newSpec, withOptionalParameter(), { allow: [issueEntry] });
      expect(report.changes[0]).toMatchObject({ kind: 'operation-modified', classification: 'additive' });
      expect(report.changes[0]).not.toHaveProperty('approval');
      expect(report.approvals.unmatched).toEqual([
        {
          index: 0,
          entry: { kind: 'operation-modified', serviceName: 'Pets', operationName: 'createPet' },
          why: 'The change is not breaking.',
        },
      ]);
      expect(diffApprovalsFail(report)).toBe(true);
    });

    /** The new document with an optional parameter: an additive change of `createPet`. */
    const withOptionalParameter = (): ApiSpec => {
      const spec = structuredClone(newSpec);
      spec.services[0].operations[0].queryParams.push({
        name: 'color',
        type: { kind: 'primitive', type: 'string' },
        required: false,
      });
      return spec;
    };

    it('fails for a named part that does not break, and still counts the part that does', () => {
      const entry: DiffApproval = {
        ...issueEntry,
        responseStatusCodeChanged: true,
        // The change sets no such part: the parameter was never removed.
        paramChanges: [{ kind: 'param-removed', paramName: 'owner', paramLocation: 'query' }],
        pathChanged: true,
      };
      const report = review(oldSpec, newSpec, { allow: [entry] });
      expect(report.changes[0].approval?.approved).toBe(true);
      expect(report.approvals.unmatched).toEqual([
        {
          index: 0,
          entry: { kind: 'operation-modified', serviceName: 'Pets', operationName: 'createPet' },
          part: { pathChanged: true },
          why: 'The change has no such part that breaks.',
        },
        {
          index: 0,
          entry: { kind: 'operation-modified', serviceName: 'Pets', operationName: 'createPet' },
          part: { paramChanges: [{ kind: 'param-removed', paramName: 'owner', paramLocation: 'query' }] },
          why: 'The change has no such part that breaks.',
        },
      ]);
      expect(diffApprovalsFail(report)).toBe(true);
      expect(explainDiffApprovals(report)).toEqual([
        'diff.allow has entries that approve nothing:',
        '  diff.allow[0] (operation-modified serviceName="Pets" operationName="createPet", part {"pathChanged":true}): The change has no such part that breaks.',
        '  diff.allow[0] (operation-modified serviceName="Pets" operationName="createPet", part {"paramChanges":[{"kind":"param-removed","paramName":"owner","paramLocation":"query"}]}): The change has no such part that breaks.',
      ]);
    });

    it('fails for a named entry of a list that is in the report but does not break', () => {
      // An optional parameter added beside the status code move: `paramChanges`
      // has an entry, and the entry is additive.
      const withOptional = withOptionalParameter();
      const entry: DiffApproval = {
        ...issueEntry,
        paramChanges: [{ kind: 'param-added', paramName: 'color', paramLocation: 'query' }],
      };
      const report = review(oldSpec, withOptional, { allow: [entry] });
      expect(report.changes[0].approval?.approved).toBe(false);
      expect(report.approvals.unmatched.map(({ part, why }) => ({ part, why }))).toEqual([
        {
          part: { paramChanges: [{ kind: 'param-added', paramName: 'color', paramLocation: 'query' }] },
          why: 'The change has no such part that breaks.',
        },
      ]);
    });
  });

  describe('matching is exact', () => {
    it.each([
      ['another case', { operationName: 'createpet' }],
      ['a wildcard', { operationName: '*' }],
      ['a prefix pattern', { operationName: 'create*' }],
      ['a regular expression', { operationName: '^create.*$' }],
      ['an empty name', { operationName: '' }],
      ['space around the name', { operationName: ' createPet ' }],
      ['another service', { serviceName: 'pets' }],
      ['another kind', { kind: 'operation-removed' }],
    ])('does not match %s', (_label, override) => {
      const report = review(oldSpec, newSpec, { allow: [{ ...issueEntry, ...override }] });
      expect(report.changes[0].approval?.approved).toBe(false);
      expect(report.approvals.invalid).toEqual([]);
      expect(report.approvals.unmatched).toHaveLength(1);
      expect(report.approvals.unmatched[0].why).toBe('The report has no such change.');
      expect(diffApprovalsFail(report)).toBe(true);
    });
  });

  describe('approved: false', () => {
    it('keeps the entry as a record: it approves nothing and is not reported as unmatched', () => {
      const record = { ...issueEntry, approved: false };
      const report = review(oldSpec, newSpec, { allow: [record] });
      expect(report.changes[0].approval?.approved).toBe(false);
      expect(report.changes[0].approval?.parts[0].approvedBy).toEqual([]);
      expect(report.approvals).toEqual({ unmatched: [], invalid: [], inactive: [0] });
      expect(diffApprovalsFail(report)).toBe(true);

      // Where its change is gone, the record does not fail the run.
      const gone = review(oldSpec, oldSpec, { allow: [record] });
      expect(gone.approvals).toEqual({ unmatched: [], invalid: [], inactive: [0] });
      expect(diffApprovalsFail(gone)).toBe(false);
    });

    it('still checks the shape of the record', () => {
      const report = review(oldSpec, oldSpec, { allow: [{ ...issueEntry, approved: false, reason: ' ' }] });
      expect(report.approvals.invalid).toEqual([{ index: 0, errors: ['diff.allow[0]: `reason` must not be blank.'] }]);
      expect(report.approvals.inactive).toEqual([]);
      expect(diffApprovalsFail(report)).toBe(true);
    });

    it('reads approved: true as the default', () => {
      const report = review(oldSpec, newSpec, { allow: [{ ...issueEntry, approved: true }] });
      expect(report.changes[0].approval?.approved).toBe(true);
      expect(report.approvals.inactive).toEqual([]);
    });
  });

  describe('document versions', () => {
    it('applies an entry whose versions are those of the two documents', () => {
      for (const versions of [
        { oldVersion: '1.0.0', newVersion: '1.0.0' },
        { oldVersion: '1.0.0' },
        { newVersion: '1.0.0' },
      ]) {
        const report = review(oldSpec, newSpec, { allow: [{ ...issueEntry, ...versions }] });
        expect(report.changes[0].approval?.approved).toBe(true);
        expect(diffApprovalsFail(report)).toBe(false);
      }
    });

    it('approves nothing with an entry for another version, and fails the run', () => {
      const next = { ...newSpec, version: '1.1.0' };
      const pinned = { ...issueEntry, oldVersion: '1.0.0', newVersion: '1.0.0' };
      const report = review(oldSpec, next, { allow: [pinned] });
      expect(report.newVersion).toBe('1.1.0');
      expect(report.changes[0].approval?.approved).toBe(false);
      expect(report.approvals.unmatched).toEqual([
        {
          index: 0,
          entry: { kind: 'operation-modified', serviceName: 'Pets', operationName: 'createPet' },
          why: 'The entry applies to the new version "1.0.0"; the new document is "1.1.0".',
        },
      ]);
      expect(diffApprovalsFail(report)).toBe(true);

      const older = review({ ...oldSpec, version: '0.9.0' }, newSpec, { allow: [pinned] });
      expect(older.approvals.unmatched[0].why).toBe(
        'The entry applies to the old version "1.0.0"; the old document is "0.9.0".',
      );
      expect(older.changes[0].approval?.approved).toBe(false);
    });

    it('compares a version as written', () => {
      const report = review(oldSpec, newSpec, { allow: [{ ...issueEntry, newVersion: '1.0' }] });
      expect(report.changes[0].approval?.approved).toBe(false);
      expect(diffApprovalsFail(report)).toBe(true);
    });

    it('takes two entries for one change that differ in their versions as two entries', () => {
      const report = review(oldSpec, newSpec, {
        allow: [
          { ...issueEntry, newVersion: '1.0.0' },
          { ...issueEntry, newVersion: '0.9.0' },
        ],
      });
      expect(report.approvals.invalid).toEqual([]);
      expect(report.changes[0].approval?.approved).toBe(true);
      // The entry for the other version approves nothing, so it has to go.
      expect(report.approvals.unmatched.map(({ index }) => index)).toEqual([1]);
    });
  });

  describe('validation', () => {
    const invalid = (config: unknown): string[] =>
      review(oldSpec, newSpec, config).approvals.invalid.flatMap(({ index, errors }) =>
        errors.map((error) => `${index ?? '-'}: ${error}`),
      );

    it.each([
      ['null', null, '`diff` must be an object, not null.'],
      ['a number', 5, '`diff` must be an object, not 5.'],
      ['a string', 'allow', '`diff` must be an object, not "allow".'],
      ['a list', [], '`diff` must be an object, not an array.'],
      ['a function', () => ({}), '`diff` must be an object, not a function.'],
    ])('refuses a section that is %s', (_label, config, message) => {
      const report = review(oldSpec, newSpec, config);
      expect(report.approvals.invalid).toEqual([{ errors: [message] }]);
      expect(report.changes[0].approval?.approved).toBe(false);
      expect(diffApprovalsFail(report)).toBe(true);
    });

    it('refuses an unknown key of the section, so a misspelled `allow` is not a silent no-op', () => {
      expect(invalid({ alow: [issueEntry] })).toEqual(['-: diff: unknown key "alow".']);
      expect(invalid({ allow: [issueEntry], strict: true })).toEqual(['-: diff: unknown key "strict".']);
      // The valid list beside the unknown key is still applied.
      expect(review(oldSpec, newSpec, { allow: [issueEntry], strict: true }).changes[0].approval?.approved).toBe(true);
    });

    it.each([
      ['an object', {}, 'an object'],
      ['a string', 'x', '"x"'],
      ['null', null, 'null'],
      ['a number', 0, '0'],
    ])('refuses a list that is %s', (_label, allow, said) => {
      expect(invalid({ allow })).toEqual([`-: \`diff.allow\` must be a list of approvals, not ${said}.`]);
    });

    it.each([
      ['null', null, 'null'],
      ['undefined', undefined, 'undefined'],
      ['a number', 5, '5'],
      ['a string', 'operation-modified', '"operation-modified"'],
      ['a list', [issueEntry], 'an array'],
      ['a boolean', true, 'true'],
      ['a bigint', 10n, 'a bigint'],
      ['a symbol', Symbol('entry'), 'a symbol'],
      ['a function', () => issueEntry, 'a function'],
    ])('refuses an entry that is %s', (_label, entry, said) => {
      expect(invalid({ allow: [entry] })).toEqual([`0: diff.allow[0] must be an object, not ${said}.`]);
    });

    it('refuses a hole in the list, and reads a list of holes in the time its entries take', () => {
      // eslint-disable-next-line no-sparse-arrays
      expect(invalid({ allow: [, issueEntry] })).toEqual(['-: diff.allow has 1 empty position.']);
      // The entry beside the hole is still applied.
      // eslint-disable-next-line no-sparse-arrays
      expect(review(oldSpec, newSpec, { allow: [, issueEntry] }).changes[0].approval?.approved).toBe(true);
      // One error for each hole would not fit in memory here.
      const sparse: unknown[] = [];
      sparse.length = 2 ** 32 - 1;
      sparse[7] = issueEntry;
      const report = review(oldSpec, newSpec, { allow: sparse });
      expect(report.approvals.invalid).toEqual([{ errors: ['diff.allow has 4294967294 empty positions.'] }]);
      expect(report.changes[0].approval?.parts[0].approvedBy.map(({ index }) => index)).toEqual([7]);
      // The same for a list of nested entries.
      const params: unknown[] = [];
      params.length = 1_000_000;
      params[0] = { kind: 'param-added', paramName: 'owner', paramLocation: 'query' };
      expect(invalid({ allow: [{ ...issueEntry, paramChanges: params }] })).toEqual([
        '0: diff.allow[0].paramChanges has 999999 empty positions.',
      ]);
    });

    it('refuses a key on a list that is not a position', () => {
      const allow: unknown[] & { note?: string } = [issueEntry];
      allow.note = 'reviewed';
      expect(invalid({ allow })).toEqual(['-: diff.allow: unknown key "note".']);
    });

    it('says each thing that is wrong with an entry, with its position', () => {
      expect(
        invalid({
          allow: [
            issueEntry,
            { kind: 'operation-modified', serviceName: 'Pets', operationName: null, issue: '', approved: 'yes' },
          ],
        }),
      ).toEqual([
        '1: diff.allow[1]: `reason` is required.',
        '1: diff.allow[1]: `issue` must not be blank.',
        '1: diff.allow[1]: `approved` must be `true` or `false`, not "yes".',
        '1: diff.allow[1]: `operationName` must be a string, or the number or boolean that the report prints, not null.',
      ]);
    });

    it.each<[string, Record<string, unknown>, string[]]>([
      [
        'no kind',
        { kind: undefined },
        [
          'diff.allow[0]: `kind` must be one of `model-removed`, `model-renamed`, `model-modified`, `enum-removed`, `enum-renamed`, `enum-modified`, `service-removed`, `operation-removed`, `operation-modified`, `base-url-changed`, `server-removed`, `server-modified`, `security-changed`, `security-scheme-added`, `security-scheme-removed`, `security-scheme-modified`, `webhook-removed`, `webhook-modified`, `callback-removed`, `callback-modified`, not undefined.',
        ],
      ],
      [
        'a kind that is not a string',
        { kind: 5 },
        [
          'diff.allow[0]: `kind` must be one of `model-removed`, `model-renamed`, `model-modified`, `enum-removed`, `enum-renamed`, `enum-modified`, `service-removed`, `operation-removed`, `operation-modified`, `base-url-changed`, `server-removed`, `server-modified`, `security-changed`, `security-scheme-added`, `security-scheme-removed`, `security-scheme-modified`, `webhook-removed`, `webhook-modified`, `callback-removed`, `callback-modified`, not 5.',
        ],
      ],
      [
        'a kind of a prototype key',
        { kind: 'constructor' },
        [
          'diff.allow[0]: `kind` must be one of `model-removed`, `model-renamed`, `model-modified`, `enum-removed`, `enum-renamed`, `enum-modified`, `service-removed`, `operation-removed`, `operation-modified`, `base-url-changed`, `server-removed`, `server-modified`, `security-changed`, `security-scheme-added`, `security-scheme-removed`, `security-scheme-modified`, `webhook-removed`, `webhook-modified`, `callback-removed`, `callback-modified`, not "constructor".',
        ],
      ],
      [
        'a kind that is never breaking',
        { kind: 'operation-added' },
        ['diff.allow[0]: a `operation-added` change is never breaking, so there is nothing to approve.'],
      ],
      [
        'a reason set to undefined',
        { reason: undefined },
        ['diff.allow[0]: `reason` is `undefined`. Give it a value, or leave the key out.'],
      ],
      ['an empty reason', { reason: '' }, ['diff.allow[0]: `reason` must not be blank.']],
      ['a blank reason', { reason: ' \n\t' }, ['diff.allow[0]: `reason` must not be blank.']],
      ['a reason that is not a string', { reason: 7 }, ['diff.allow[0]: `reason` must be a string, not 7.']],
      ['an issue that is not a string', { issue: 12 }, ['diff.allow[0]: `issue` must be a string, not 12.']],
      ['a blank issue', { issue: '  ' }, ['diff.allow[0]: `issue` must not be blank.']],
      [
        'approved that is not a boolean',
        { approved: 'false' },
        ['diff.allow[0]: `approved` must be `true` or `false`, not "false".'],
      ],
      ['approved that is null', { approved: null }, ['diff.allow[0]: `approved` must be `true` or `false`, not null.']],
      [
        'a version that is not a string',
        { oldVersion: true },
        ['diff.allow[0]: `oldVersion` must be a string, or the number that the report prints, not true.'],
      ],
      [
        'a version that is a list',
        { newVersion: ['1.0.0'] },
        ['diff.allow[0]: `newVersion` must be a string, or the number that the report prints, not an array.'],
      ],
      [
        'a key set to undefined',
        { serviceName: undefined },
        ['diff.allow[0]: `serviceName` is `undefined`. Give it a value, or leave the key out.'],
      ],
      ['a count of zero', { count: 0 }, ['diff.allow[0]: `count` must be a whole number of 1 or more, not 0.']],
      [
        'a count that is a fraction',
        { count: 1.5 },
        ['diff.allow[0]: `count` must be a whole number of 1 or more, not 1.5.'],
      ],
      [
        'a count that is a string',
        { count: '2' },
        ['diff.allow[0]: `count` must be a whole number of 1 or more, not "2".'],
      ],
      [
        'a key that is null',
        { serviceName: null },
        ['diff.allow[0]: `serviceName` must be a string, or the number or boolean that the report prints, not null.'],
      ],
      [
        'a key that is a list',
        { operationName: ['createPet'] },
        [
          'diff.allow[0]: `operationName` must be a string, or the number or boolean that the report prints, not an array.',
        ],
      ],
      [
        'an unknown key',
        { operation: 'createPet' },
        [
          'diff.allow[0]: unknown key "operation". The parts an entry can name here are `responseChanged`, `responseStatusCodeChanged`, `requestBodyChanged`, `requestBodyRequiredChanged`, `requestBodyEncodingChanged`, `requestBodyContentTypesChanged`, `httpMethodChanged`, `pathChanged`, `paginatedChanged`, `paginationStrategyChanged`, `paginationParamChanged`, `paginationLimitParamChanged`, `paginationDataPathChanged`, `paginationPageStartChanged`, `paginationEndOfIterationChanged`, `injectIdempotencyKeyChanged`, `errorsChanged`, `fallbackResponsesChanged`, `securityChanged`, `paramChanges`, `responseContentTypeChanges`, `responseHeaderChanges`, `serverChanges`, `envelopeFieldChanges`.',
        ],
      ],
    ])('refuses an entry with %s', (_label, override, errors) => {
      const report = review(oldSpec, newSpec, { allow: [{ ...issueEntry, ...override }] });
      expect(report.approvals.invalid).toEqual([{ index: 0, errors }]);
      // An entry that is not valid approves nothing.
      expect(report.changes[0].approval?.approved).toBe(false);
      expect(report.approvals.unmatched).toEqual([]);
      expect(diffApprovalsFail(report)).toBe(true);
    });

    it.each<[string, Record<string, unknown>, string]>([
      [
        'a flag of the report that is always additive',
        { tagsChanged: true },
        'diff.allow[0]: unknown key "tagsChanged".',
      ],
      [
        'a flag that only says a list is not empty',
        { serversChanged: true },
        'diff.allow[0]: unknown key "serversChanged".',
      ],
      [
        'a misspelled flag',
        { responseStatusCodeChange: true },
        'diff.allow[0]: unknown key "responseStatusCodeChange".',
      ],
      ['a misspelled approved', { aproved: false }, 'diff.allow[0]: unknown key "aproved".'],
      ['a misspelled version', { oldversion: '1.0.0' }, 'diff.allow[0]: unknown key "oldversion".'],
      ['a symbol key', { [Symbol('responseStatusCodeChanged')]: true }, 'diff.allow[0]: unknown key of type symbol.'],
      [
        'a flag set to false',
        { responseStatusCodeChanged: false },
        'diff.allow[0]: `responseStatusCodeChanged` must be `true` to name the part, not false.',
      ],
      [
        'a flag set to a string',
        { responseStatusCodeChanged: 'true' },
        'diff.allow[0]: `responseStatusCodeChanged` must be `true` to name the part, not "true".',
      ],
      [
        'an empty list of parts',
        { paramChanges: [] },
        'diff.allow[0].paramChanges must be a list that is not empty, not an array: name each entry it covers.',
      ],
      [
        'a list of parts that is not a list',
        { paramChanges: true },
        'diff.allow[0].paramChanges must be a list that is not empty, not true: name each entry it covers.',
      ],
      [
        'a nested entry that is not an object',
        { paramChanges: ['owner'] },
        'diff.allow[0].paramChanges[0] must be an object, not "owner".',
      ],
      [
        'a nested entry of an unknown kind',
        { paramChanges: [{ kind: 'param-renamed', paramName: 'owner', paramLocation: 'query' }] },
        'diff.allow[0].paramChanges[0]: `kind` must be one of `param-added`, `param-removed`, `param-type-changed`, `param-format-changed`, `param-required-changed`, `param-default-changed`, `param-deprecated-changed`, `param-description-changed`, `param-name-changed`, `param-content-type-changed`, `param-serialization-changed`, `param-constraints-changed`, not "param-renamed".',
      ],
      [
        'a nested entry without its location',
        { paramChanges: [{ kind: 'param-added', paramName: 'owner' }] },
        'diff.allow[0].paramChanges[0]: `paramLocation` is required.',
      ],
      [
        'a nested entry with an unknown key',
        { paramChanges: [{ kind: 'param-added', paramName: 'owner', paramLocation: 'query', details: 'x' }] },
        'diff.allow[0].paramChanges[0]: unknown key "details".',
      ],
      [
        'a nested entry given two times',
        {
          paramChanges: [
            { kind: 'param-added', paramName: 'owner', paramLocation: 'query' },
            { paramLocation: 'query', paramName: 'owner', kind: 'param-added' },
          ],
        },
        'diff.allow[0].paramChanges[1] is given two times.',
      ],
      [
        'a status code that is a string',
        { responseHeaderChanges: [{ kind: 'header-removed', headerName: 'ETag', statusCode: '200' }] },
        'diff.allow[0].responseHeaderChanges[0]: `statusCode` must be a number, not "200".',
      ],
      [
        'a status code that is not a number',
        { responseContentTypeChanges: [{ statusCode: Number.NaN }] },
        'diff.allow[0].responseContentTypeChanges[0]: `statusCode` must be a number, not NaN.',
      ],
      [
        'a server change that is never breaking',
        { serverChanges: [{ kind: 'server-added', url: 'https://api.example.com' }] },
        'diff.allow[0].serverChanges[0]: a `server-added` entry is never breaking, so there is nothing to approve.',
      ],
      [
        'a parameter change that is never breaking',
        { paramChanges: [{ kind: 'param-deprecated-changed', paramName: 'owner', paramLocation: 'query' }] },
        'diff.allow[0].paramChanges[0]: a `param-deprecated-changed` entry is never breaking, so there is nothing to approve.',
      ],
      [
        'a response header change that is never breaking',
        { responseHeaderChanges: [{ kind: 'header-added', headerName: 'ETag', statusCode: 201 }] },
        'diff.allow[0].responseHeaderChanges[0]: a `header-added` entry is never breaking, so there is nothing to approve.',
      ],
      [
        'an envelope field change that is never breaking',
        { envelopeFieldChanges: [{ kind: 'field-format-changed', fieldName: 'total' }] },
        'diff.allow[0].envelopeFieldChanges[0]: a `field-format-changed` entry is never breaking, so there is nothing to approve.',
      ],
      [
        'a variable change that is never breaking, two levels down',
        {
          serverChanges: [
            {
              kind: 'server-modified',
              url: 'https://a.example.com',
              variableChanges: [{ kind: 'variable-added', variableName: 'region' }],
            },
          ],
        },
        'diff.allow[0].serverChanges[0].variableChanges[0]: a `variable-added` entry is never breaking, so there is nothing to approve.',
      ],
      [
        'a part two levels down that is not known',
        { serverChanges: [{ kind: 'server-modified', url: 'https://a.example.com', variableChange: [] }] },
        'diff.allow[0].serverChanges[0]: unknown key "variableChange". The parts an entry can name here are `variableChanges`.',
      ],
    ])('refuses %s, so a typo never widens an approval', (_label, override, message) => {
      const report = review(oldSpec, newSpec, { allow: [{ ...issueEntry, ...override }] });
      expect(report.approvals.invalid).toHaveLength(1);
      expect(report.approvals.invalid[0].index).toBe(0);
      expect(report.approvals.invalid[0].errors[0].startsWith(message), report.approvals.invalid[0].errors[0]).toBe(
        true,
      );
      expect(report.changes[0].approval?.approved).toBe(false);
      expect(diffApprovalsFail(report)).toBe(true);
    });

    it('refuses an entry without a key that is required', () => {
      for (const key of ['reason', 'serviceName', 'operationName'] as const) {
        const entry = Object.fromEntries(Object.entries(issueEntry).filter(([name]) => name !== key));
        expect(invalid({ allow: [entry] })).toEqual([`0: diff.allow[0]: \`${key}\` is required.`]);
      }
    });

    it('refuses a key set to undefined, so a value computed from nothing never makes an entry wider', () => {
      // `paramChanges: list.length ? list : undefined` must not read as an
      // entry for the whole change, and a version from an unset variable
      // must not read as an entry for each version.
      const widened: Array<[Record<string, unknown>, string]> = [
        [{ paramChanges: undefined }, 'paramChanges'],
        [{ responseStatusCodeChanged: undefined }, 'responseStatusCodeChanged'],
        [{ newVersion: undefined }, 'newVersion'],
        [{ oldVersion: undefined }, 'oldVersion'],
        [{ approved: undefined }, 'approved'],
        [{ issue: undefined }, 'issue'],
        [{ count: undefined }, 'count'],
      ];
      for (const [override, key] of widened) {
        const report = review(oldSpec, laterSpec, { allow: [{ ...issueEntry, ...override }] });
        expect(report.approvals.invalid, key).toEqual([
          { index: 0, errors: [`diff.allow[0]: \`${key}\` is \`undefined\`. Give it a value, or leave the key out.`] },
        ]);
        expect(report.summary.unapprovedBreaking, key).toBe(1);
        expect(
          report.changes[0].approval?.parts.map((part) => part.approved),
          key,
        ).toEqual([false, false]);
        expect(diffApprovalsFail(report), key).toBe(true);
      }
      // The same one level down.
      expect(
        invalid({
          allow: [
            {
              ...issueEntry,
              paramChanges: [{ kind: 'param-added', paramName: 'owner', paramLocation: 'query', count: undefined }],
            },
          ],
        }),
      ).toEqual(['0: diff.allow[0].paramChanges[0]: `count` is `undefined`. Give it a value, or leave the key out.']);
    });

    it('refuses an own `__proto__` key', () => {
      const entry = JSON.parse(
        '{"kind":"operation-modified","serviceName":"Pets","operationName":"createPet","reason":"r","__proto__":{"approved":false}}',
      );
      expect(Object.hasOwn(entry, '__proto__')).toBe(true);
      expect(invalid({ allow: [entry] })).toEqual([
        '0: diff.allow[0]: unknown key "__proto__". The parts an entry can name here are `responseChanged`, `responseStatusCodeChanged`, `requestBodyChanged`, `requestBodyRequiredChanged`, `requestBodyEncodingChanged`, `requestBodyContentTypesChanged`, `httpMethodChanged`, `pathChanged`, `paginatedChanged`, `paginationStrategyChanged`, `paginationParamChanged`, `paginationLimitParamChanged`, `paginationDataPathChanged`, `paginationPageStartChanged`, `paginationEndOfIterationChanged`, `injectIdempotencyKeyChanged`, `errorsChanged`, `fallbackResponsesChanged`, `securityChanged`, `paramChanges`, `responseContentTypeChanges`, `responseHeaderChanges`, `serverChanges`, `envelopeFieldChanges`.',
      ]);
      expect(invalid(JSON.parse('{"allow":[],"__proto__":{"allow":[]}}'))).toEqual([
        '-: diff: unknown key "__proto__".',
      ]);
    });

    it('reads nothing from the prototype of an entry or of the section', () => {
      // Each key is on the prototype, so the entry itself has none.
      const inherited = Object.create(issueEntry);
      expect(invalid({ allow: [inherited] })[0]).toMatch(/^0: diff\.allow\[0\]: `kind` must be one of /);
      // A section that only inherits `allow` gives no list.
      const section = Object.create({ allow: [issueEntry] });
      expect(diffSpecs(oldSpec, newSpec, section)).toEqual(diffSpecs(oldSpec, newSpec));
      // And a name `Object.prototype` has is not a kind, a part or a key.
      expect(invalid({ allow: [{ ...issueEntry, toString: true }] })[0]).toMatch(/unknown key "toString"/);
    });

    it('never throws for a value that fails when it is read', () => {
      const getter = { ...issueEntry };
      Object.defineProperty(getter, 'reason', {
        enumerable: true,
        get() {
          throw new Error('no reason today');
        },
      });
      const proxy = new Proxy(
        {},
        {
          ownKeys() {
            throw new TypeError('no keys');
          },
          getOwnPropertyDescriptor() {
            throw new TypeError('no descriptor');
          },
        },
      );
      const hostile = {
        get message(): string {
          throw new Error('no message');
        },
      };
      Object.setPrototypeOf(hostile, Error.prototype);
      const throwsHostile = { ...issueEntry };
      Object.defineProperty(throwsHostile, 'kind', {
        enumerable: true,
        get() {
          throw hostile;
        },
      });
      expect(invalid({ allow: [getter, proxy, throwsHostile, issueEntry] })).toEqual([
        '0: diff.allow[0] cannot be read: no reason today',
        '1: diff.allow[1] cannot be read: no keys',
        '2: diff.allow[2] cannot be read: the value throws when it is read',
      ]);
      // The valid entry beside them is still applied.
      expect(review(oldSpec, newSpec, { allow: [getter, proxy, issueEntry] }).changes[0].approval?.approved).toBe(true);

      const list = new Proxy([issueEntry], {
        get(target, key, receiver) {
          if (key === 'length') throw new RangeError('no length');
          return Reflect.get(target, key, receiver);
        },
      });
      expect(invalid({ allow: list })).toEqual(['-: `diff` cannot be read: no length']);
      const section = new Proxy(
        {},
        {
          ownKeys() {
            throw new TypeError('closed');
          },
        },
      );
      expect(invalid(section)).toEqual(['-: `diff` cannot be read: closed']);
    });

    it('refuses the same active entry given two times, whatever its reason and the order of its keys', () => {
      const again = {
        reason: 'Once more.',
        serviceName: 'Pets',
        operationName: 'createPet',
        kind: 'operation-modified',
      };
      const report = review(oldSpec, newSpec, { allow: [issueEntry, again] });
      expect(report.approvals.invalid).toEqual([
        { index: 1, errors: ['diff.allow[1] is the same entry as diff.allow[0].'] },
      ]);
      // The first one still applies; the run fails for the second.
      expect(report.changes[0].approval?.approved).toBe(true);
      expect(report.changes[0].approval?.parts[0].approvedBy.map(({ index }) => index)).toEqual([0]);
      expect(diffApprovalsFail(report)).toBe(true);

      // The same parts in another order are the same entry.
      const parts = (order: 'a' | 'b'): Record<string, unknown> => ({
        ...issueEntry,
        ...(order === 'a'
          ? { responseStatusCodeChanged: true, pathChanged: true }
          : { pathChanged: true, responseStatusCodeChanged: true }),
      });
      expect(invalid({ allow: [parts('a'), parts('b')] })).toEqual([
        '1: diff.allow[1] is the same entry as diff.allow[0].',
      ]);
      // An entry that names a part is not the entry that names none.
      expect(invalid({ allow: [issueEntry, { ...issueEntry, responseStatusCodeChanged: true }] })).toEqual([]);
      // And a record is not compared.
      expect(
        invalid({ allow: [issueEntry, { ...issueEntry, approved: false }, { ...issueEntry, approved: false }] }),
      ).toEqual([]);
    });

    it('applies the valid entries beside one that is not valid', () => {
      const report = review(oldSpec, laterSpec, {
        allow: [
          { ...issueEntry, responseStatusCodeChanged: true },
          { ...issueEntry, paramChanges: [{ kind: 'param-added', paramName: 'owner' }] },
        ],
      });
      expect(report.changes[0].approval?.parts.map((part) => part.approved)).toEqual([true, false]);
      expect(report.approvals.invalid).toEqual([
        { index: 1, errors: ['diff.allow[1].paramChanges[0]: `paramLocation` is required.'] },
      ]);
      expect(explainDiffApprovals(report)).toEqual([
        '1 breaking change is not approved:',
        '  operation-modified serviceName="Pets" operationName="createPet"',
        '    not approved: {"paramChanges":[{"kind":"param-added","paramName":"owner","paramLocation":"query"}]}',
        'The `diff` section is not valid:',
        '  diff.allow[1].paramChanges[0]: `paramLocation` is required.',
      ]);
    });
  });
});

describe('diff approvals — each kind that can break', () => {
  const reason = 'Accepted.';
  const limitRemoved = { kind: 'param-removed', paramName: 'limit', paramLocation: 'query' };
  const onOperation = { serviceName: 'Pets', operationName: 'createPet' };
  const callbackKeys = { name: 'petAdopted', expression: '{$request.body#/callbackUrl}', httpMethod: 'post' };

  /**
   * One row for each kind: the edit of `baseSpec` (`reverse` reads it new →
   * old), and the typed entries that approve each breaking change of the
   * report. The entries are written by hand, so the type `DiffApproval`
   * and the check at run time are held to the same shape.
   */
  const rows: Array<{ kind: string; edit: string; reverse?: boolean; allow: DiffApproval[] }> = [
    { kind: 'model-removed', edit: 'model removed', allow: [{ kind: 'model-removed', name: 'Legacy', reason }] },
    {
      kind: 'model-renamed',
      edit: 'model renamed',
      allow: [{ kind: 'model-renamed', oldName: 'Owner', newName: 'Keeper', reason }],
    },
    {
      kind: 'model-modified',
      edit: 'field removed',
      allow: [
        { kind: 'model-modified', name: 'Pet', fieldChanges: [{ kind: 'field-removed', fieldName: 'tag' }], reason },
      ],
    },
    { kind: 'enum-removed', edit: 'enum removed', allow: [{ kind: 'enum-removed', name: 'LegacyKind', reason }] },
    {
      kind: 'enum-renamed',
      edit: 'enum renamed',
      allow: [{ kind: 'enum-renamed', oldName: 'PetStatus', newName: 'Status', reason }],
    },
    {
      kind: 'enum-modified',
      edit: 'enum value removed',
      allow: [
        { kind: 'enum-modified', name: 'Sort', valueChanges: [{ kind: 'value-removed', valueName: 'desc' }], reason },
      ],
    },
    { kind: 'service-removed', edit: 'service removed', allow: [{ kind: 'service-removed', name: 'Admin', reason }] },
    {
      kind: 'operation-removed',
      edit: 'operation removed',
      allow: [{ kind: 'operation-removed', serviceName: 'Pets', operationName: 'getPet', reason }],
    },
    {
      kind: 'operation-modified',
      edit: 'path changed',
      allow: [{ kind: 'operation-modified', ...onOperation, pathChanged: true, reason }],
    },
    {
      kind: 'base-url-changed',
      edit: 'servers reordered',
      allow: [{ kind: 'base-url-changed', reason }],
    },
    {
      kind: 'server-removed',
      edit: 'second server removed',
      allow: [{ kind: 'server-removed', url: 'https://staging.api.example.com', reason }],
    },
    {
      kind: 'server-modified',
      edit: 'server variable enum value removed',
      allow: [
        {
          kind: 'server-modified',
          url: 'https://{region}.api.example.com',
          variableChanges: [{ kind: 'variable-enum-value-removed', variableName: 'region', value: 'us' }],
          reason,
        },
      ],
    },
    { kind: 'security-changed', edit: 'document security replaced', allow: [{ kind: 'security-changed', reason }] },
    {
      kind: 'security-scheme-added',
      edit: 'security scheme definition removed',
      reverse: true,
      allow: [{ kind: 'security-scheme-added', schemeName: 'key', reason }],
    },
    {
      kind: 'security-scheme-removed',
      edit: 'security scheme definition removed',
      allow: [{ kind: 'security-scheme-removed', schemeName: 'key', reason }],
    },
    {
      kind: 'security-scheme-modified',
      edit: 'security scheme header renamed',
      allow: [{ kind: 'security-scheme-modified', schemeName: 'key', reason }],
    },
    {
      kind: 'webhook-removed',
      edit: 'webhook removed',
      allow: [{ kind: 'webhook-removed', name: 'petLost', httpMethod: 'post', reason }],
    },
    {
      kind: 'webhook-modified',
      edit: 'webhook: header removed',
      allow: [
        {
          kind: 'webhook-modified',
          name: 'petReturned',
          httpMethod: 'post',
          paramChanges: [{ kind: 'param-removed', paramName: 'X-Sig', paramLocation: 'header' }],
          reason,
        },
      ],
    },
    {
      kind: 'callback-removed',
      edit: 'nested callback removed',
      allow: [
        {
          kind: 'callback-removed',
          name: 'receipt',
          expression: '{$request.body#/callbackUrl}',
          httpMethod: 'post',
          ...onOperation,
          parents: [callbackKeys],
          reason,
        },
      ],
    },
    {
      kind: 'callback-modified',
      edit: 'webhook callback: accepted response removed',
      allow: [
        {
          kind: 'callback-modified',
          name: 'returnConfirmed',
          expression: '{$request.body#/callbackUrl}',
          httpMethod: 'post',
          webhookName: 'petReturned',
          webhookMethod: 'post',
          responsesChanged: true,
          reason,
        },
      ],
    },
  ];

  it.each(rows)('approves a $kind change', ({ kind, edit, reverse, allow }) => {
    const [oldSpec, newSpec] = reverse ? [edited(edit), baseSpec()] : [baseSpec(), edited(edit)];
    const open = review(oldSpec, newSpec, { allow: [] });
    const breaking = open.changes.filter((change) => change.classification === 'breaking');
    expect(breaking.map((change) => change.kind)).toEqual([kind]);
    expect(diffApprovalsFail(open)).toBe(true);

    const report = diffSpecs(oldSpec, newSpec, { allow });
    expect(report.approvals).toEqual({ unmatched: [], invalid: [], inactive: [] });
    expect(report.summary).toMatchObject({ breaking: 1, approvedBreaking: 1, unapprovedBreaking: 0 });
    expect(report.changes.find((change) => change.kind === kind)?.approval?.approved).toBe(true);
    expect(diffApprovalsFail(report)).toBe(false);
  });

  it('has a row for each kind the schema says can break', async () => {
    const { CHANGE_SCHEMA } = await import('../../src/differ/breaking-parts.js');
    const kinds = Object.entries(CHANGE_SCHEMA)
      .filter(([, schema]) => schema.breaks)
      .map(([kind]) => kind);
    expect(rows.map((row) => row.kind).sort()).toEqual(kinds.sort());
  });

  it('refuses a nested entry of a kind that never breaks, on each kind of change', () => {
    const refused = (entry: Record<string, unknown>): string[] =>
      review(baseSpec(), baseSpec(), { allow: [{ ...entry, reason }] }).approvals.invalid.flatMap(
        ({ errors }) => errors,
      );
    expect(
      refused({
        kind: 'model-modified',
        name: 'Shape',
        variantChanges: [{ kind: 'variant-added', variant: 'Circle' }],
      }),
    ).toEqual([
      'diff.allow[0].variantChanges[0]: a `variant-added` entry is never breaking, so there is nothing to approve.',
    ]);
    expect(
      refused({
        kind: 'model-modified',
        name: 'Pet',
        fieldChanges: [{ kind: 'field-deprecated-changed', fieldName: 'tag' }],
      }),
    ).toEqual([
      'diff.allow[0].fieldChanges[0]: a `field-deprecated-changed` entry is never breaking, so there is nothing to approve.',
    ]);
    expect(
      refused({
        kind: 'enum-modified',
        name: 'Sort',
        valueChanges: [{ kind: 'value-deprecated-changed', valueName: 'asc' }],
      }),
    ).toEqual([
      'diff.allow[0].valueChanges[0]: a `value-deprecated-changed` entry is never breaking, so there is nothing to approve.',
    ]);
    // A webhook reads its parameters: one that is added never breaks there,
    // and it can break on an operation, which sends them.
    const added = { kind: 'param-added', paramName: 'X-New', paramLocation: 'header' };
    expect(
      refused({ kind: 'webhook-modified', name: 'petReturned', httpMethod: 'post', paramChanges: [added] }),
    ).toEqual([
      'diff.allow[0].paramChanges[0]: a `param-added` entry is never breaking, so there is nothing to approve.',
    ]);
    expect(
      refused({ kind: 'operation-modified', serviceName: 'Pets', operationName: 'listPets', paramChanges: [added] }),
    ).toEqual([]);
  });

  it('says a nested kind never breaks exactly where its classifier never returns breaking', () => {
    // The schema is what an approval is read through; these three
    // classifiers decide the entries. Each kind is asked with each flag and
    // each direction, so the two cannot differ for a kind.
    const flags = [undefined, true, false];
    const directions = ['request', 'response', 'both', 'unknown'] as const;
    const breaks = (
      classify: (flag?: boolean, direction?: (typeof directions)[number]) => { classification: string },
    ) => flags.some((flag) => directions.some((direction) => classify(flag, direction).classification === 'breaking'));
    const schemaOf = (list: { kinds?: Record<string, { breaks: boolean }> }) =>
      Object.fromEntries(Object.entries(list.kinds!).map(([kind, schema]) => [kind, schema.breaks]));

    const fields = MODEL_MODIFIED.lists.fieldChanges;
    expect(schemaOf(fields)).toEqual(
      Object.fromEntries(
        Object.keys(fields.kinds!).map((kind) => [
          kind,
          breaks((flag, direction) => classifyFieldChange(kind as never, 'x', flag, direction)),
        ]),
      ),
    );
    const params = OPERATION_MODIFIED.lists.paramChanges;
    expect(schemaOf(params)).toEqual(
      Object.fromEntries(
        Object.keys(params.kinds!).map((kind) => [
          kind,
          breaks((flag) => classifyParamChange(kind as never, 'x', flag)),
        ]),
      ),
    );
    const headers = OPERATION_MODIFIED.lists.responseHeaderChanges;
    expect(schemaOf(headers)).toEqual(
      Object.fromEntries(
        Object.keys(headers.kinds!).map((kind) => [
          kind,
          breaks((flag) => classifyResponseHeaderChange(kind as never, 'x', flag)),
        ]),
      ),
    );
  });

  it('names a callback by its owner: the same triple on a webhook is another callback', () => {
    const oldSpec = baseSpec();
    const newSpec = edited('callback removed');
    const onWebhook: DiffApproval = {
      kind: 'callback-removed',
      ...callbackKeys,
      webhookName: 'petReturned',
      webhookMethod: 'post',
      reason,
    };
    const report = diffSpecs(oldSpec, newSpec, { allow: [onWebhook] });
    expect(report.changes.find((change) => change.kind === 'callback-removed')?.approval).toMatchObject({
      approved: false,
      entry: { kind: 'callback-removed', ...callbackKeys, ...onOperation },
    });
    expect(report.approvals.unmatched.map(({ why }) => why)).toEqual(['The report has no such change.']);
    // A nested callback is not its parent: `parents` is part of what names it.
    const nested = diffSpecs(baseSpec(), edited('nested callback removed'), {
      allow: [{ kind: 'callback-removed', ...callbackKeys, name: 'receipt', ...onOperation, reason }],
    });
    expect(nested.summary.unapprovedBreaking).toBe(1);
    expect(nested.approvals.unmatched).toHaveLength(1);
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      'no owner',
      {},
      'diff.allow[0]: name the owner with exactly one of `serviceName` and `operationName`, or `webhookName` and `webhookMethod`.',
    ],
    [
      'two owners',
      { ...onOperation, webhookName: 'petReturned', webhookMethod: 'post' },
      'diff.allow[0]: name the owner with exactly one of `serviceName` and `operationName`, or `webhookName` and `webhookMethod`.',
    ],
    [
      'half an owner',
      { serviceName: 'Pets' },
      'diff.allow[0]: name the owner with exactly one of `serviceName` and `operationName`, or `webhookName` and `webhookMethod`.',
    ],
    [
      'parents that are not a list',
      { ...onOperation, parents: 'petAdopted' },
      'diff.allow[0].parents must be a list of callbacks that is not empty, not "petAdopted".',
    ],
    [
      'empty parents',
      { ...onOperation, parents: [] },
      'diff.allow[0].parents must be a list of callbacks that is not empty, not an array.',
    ],
    [
      'a parent without its method',
      { ...onOperation, parents: [{ name: 'petAdopted', expression: 'x' }] },
      'diff.allow[0].parents[0]: `httpMethod` must be a string, not undefined.',
    ],
    [
      'a parent with an unknown key',
      { ...onOperation, parents: [{ ...callbackKeys, serviceName: 'Pets' }] },
      'diff.allow[0].parents[0]: unknown key "serviceName".',
    ],
    [
      'a parent that is not an object',
      { ...onOperation, parents: [null] },
      'diff.allow[0].parents[0] must be an object, not null.',
    ],
  ])('refuses a callback entry with %s', (_label, owner, message) => {
    const report = review(baseSpec(), edited('callback removed'), {
      allow: [{ kind: 'callback-removed', ...callbackKeys, ...owner, reason }],
    });
    expect(report.approvals.invalid).toEqual([{ index: 0, errors: [message] }]);
  });

  it('narrows a server change of an operation as the document-level change is narrowed', () => {
    const oldSpec = baseSpec();
    const newSpec = edited('operation server variable enum values removed', 'operation server variable default moved');
    const open = review(oldSpec, newSpec, { allow: [] });
    const change = open.changes.find((candidate) => candidate.kind === 'operation-modified')!;
    expect(change.approval?.parts.map(({ part }) => part)).toEqual([
      { serverChanges: [{ kind: 'base-url-changed' }] },
      {
        serverChanges: [
          {
            kind: 'server-modified',
            url: 'https://{zone}.uploads.example.com',
            variableChanges: [{ kind: 'variable-default-changed', variableName: 'zone' }],
          },
        ],
      },
      {
        serverChanges: [
          {
            kind: 'server-modified',
            url: 'https://{zone}.uploads.example.com',
            variableChanges: [{ kind: 'variable-enum-value-removed', variableName: 'zone', value: 'b' }],
          },
        ],
      },
    ]);

    // An entry for the server covers each variable change below it; one for
    // a variable change covers that one only.
    const server: DiffApproval = {
      kind: 'operation-modified',
      ...onOperation,
      serverChanges: [
        { kind: 'base-url-changed' },
        { kind: 'server-modified', url: 'https://{zone}.uploads.example.com' },
      ],
      reason,
    };
    expect(diffSpecs(oldSpec, newSpec, { allow: [server] }).summary.unapprovedBreaking).toBe(0);
    const oneVariable: DiffApproval = {
      kind: 'operation-modified',
      ...onOperation,
      serverChanges: [
        { kind: 'base-url-changed' },
        {
          kind: 'server-modified',
          url: 'https://{zone}.uploads.example.com',
          variableChanges: [{ kind: 'variable-default-changed', variableName: 'zone' }],
        },
      ],
      reason,
    };
    const partly = diffSpecs(oldSpec, newSpec, { allow: [oneVariable] });
    expect(
      partly.changes
        .find((candidate) => candidate.kind === 'operation-modified')
        ?.approval?.parts.map((part) => part.approved),
    ).toEqual([true, true, false]);
    expect(diffApprovalsFail(partly)).toBe(true);
    // The value is part of what names an enum value change.
    const otherValue = diffSpecs(oldSpec, newSpec, {
      allow: [
        {
          kind: 'operation-modified',
          ...onOperation,
          serverChanges: [
            {
              kind: 'server-modified',
              url: 'https://{zone}.uploads.example.com',
              variableChanges: [{ kind: 'variable-enum-value-removed', variableName: 'zone' }],
            },
          ],
          reason,
        },
      ],
    });
    expect(otherValue.approvals.unmatched.map(({ why }) => why)).toEqual(['The change has no such part that breaks.']);
  });

  it('refuses a part that one entry names two times, in each order of the nested entries and of their parts', () => {
    const oldSpec = baseSpec();
    const newSpec = edited('operation server variable enum values removed', 'operation server variable default moved');
    const a = { kind: 'variable-default-changed', variableName: 'zone' };
    const b = { kind: 'variable-enum-value-removed', variableName: 'zone', value: 'b' };
    const c = { kind: 'variable-removed', variableName: 'zone' };
    const server = (...variableChanges: unknown[]) => ({
      kind: 'server-modified',
      url: 'https://{zone}.uploads.example.com',
      ...(variableChanges.length > 0 ? { variableChanges } : {}),
    });
    const errorsOf = (...serverChanges: unknown[]): string[] =>
      review(oldSpec, newSpec, {
        allow: [{ kind: 'operation-modified', ...onOperation, serverChanges, reason }],
      }).approvals.invalid.flatMap(({ errors }) => errors);
    const twice = (part: unknown): string =>
      `diff.allow[0].serverChanges[1] names a part that diff.allow[0].serverChanges[0] names too: ${JSON.stringify({
        serverChanges: [
          { kind: 'server-modified', url: 'https://{zone}.uploads.example.com', variableChanges: [part] },
        ],
      })}.`;

    expect(errorsOf(server(a, b))).toEqual([]);
    expect(errorsOf(server(a), server(b))).toEqual([]);
    // The same parts, in the same order and in the reverse order.
    expect(errorsOf(server(a, b), server(a, b))).toEqual([twice(a)]);
    expect(errorsOf(server(a, b), server(b, a))).toEqual([twice(b)]);
    // One part in common.
    expect(errorsOf(server(a, b), server(b, c))).toEqual([twice(b)]);
    expect(errorsOf(server(a, b), server(c, a))).toEqual([twice(a)]);
    // The nested entry itself two times, and one name with two counts.
    const given =
      'diff.allow[0].serverChanges[1] is given two times. To name two entries of the report, give `count: 2` one time.';
    expect(errorsOf(server(), server())).toEqual([given]);
    expect(errorsOf(server(), { ...server(), count: 2 })).toEqual([given]);
    // The same part two times in one list below.
    expect(errorsOf(server(a, a))).toEqual([
      'diff.allow[0].serverChanges[0].variableChanges[1] is given two times. To name two entries of the report, give `count: 2` one time.',
    ]);
    // A nested entry beside a part below the same entry names two parts, not one two times.
    expect(errorsOf(server(), server(a))).toEqual([]);

    // Two entries of the list that name the same parts are the same entry, whatever their order.
    const whole = (...serverChanges: unknown[]) => ({
      kind: 'operation-modified',
      ...onOperation,
      serverChanges,
      reason,
    });
    for (const second of [whole(server(b, a)), whole(server(b), server(a))]) {
      expect(
        review(oldSpec, newSpec, { allow: [whole(server(a, b)), second] }).approvals.invalid.flatMap(
          ({ errors }) => errors,
        ),
      ).toEqual(['diff.allow[1] is the same entry as diff.allow[0].']);
    }
  });

  it('names a parameter by its location: a header and a query parameter of one name are two parameters', () => {
    // The required query `X-Trace` is added beside the header `X-Trace`.
    const oldSpec = baseSpec();
    const newSpec = edited('parameter of the same name added in another location');
    const open = review(oldSpec, newSpec, { allow: [] });
    expect(open.changes[0].approval?.parts.map(({ part }) => part)).toEqual([
      { paramChanges: [{ kind: 'param-added', paramName: 'X-Trace', paramLocation: 'query' }] },
    ]);
    const header = diffSpecs(oldSpec, newSpec, {
      allow: [
        {
          kind: 'operation-modified',
          serviceName: 'Pets',
          operationName: 'listPets',
          paramChanges: [{ kind: 'param-added', paramName: 'X-Trace', paramLocation: 'header' }],
          reason,
        },
      ],
    });
    expect(header.summary.unapprovedBreaking).toBe(1);
    expect(header.approvals.unmatched).toHaveLength(1);
  });

  describe('two entries of a list that carry one kind and one set of keys', () => {
    /** `baseSpec` whose request union `PetRef` is two `string` variants, each with its own pattern. */
    const twoStrings = (first: string, second: string): ApiSpec => {
      const spec = baseSpec();
      spec.models.find((model) => model.name === 'PetRef')!.variants = [
        { kind: 'primitive', type: 'string', constraints: { pattern: first } },
        { kind: 'primitive', type: 'string', constraints: { pattern: second } },
      ];
      return spec;
    };
    const oldSpec = twoStrings('^user_', '^org_');
    const oneTightened = twoStrings('^user_[a-z]+$', '^org_');
    const bothTightened = twoStrings('^user_[a-z]+$', '^org_[a-z]+$');
    const named = { kind: 'variant-constraints-changed', variant: 'string' } as const;
    const forOne: DiffApproval = { kind: 'model-modified', name: 'PetRef', variantChanges: [named], reason };

    it('names one of them without a count', () => {
      const open = review(oldSpec, oneTightened, { allow: [] });
      expect(open.changes[0].approval?.parts.map(({ part }) => part)).toEqual([{ variantChanges: [named] }]);
      const report = diffSpecs(oldSpec, oneTightened, { allow: [forOne] });
      expect(report.summary).toMatchObject({ breaking: 1, approvedBreaking: 1, unapprovedBreaking: 0 });
      expect(diffApprovalsFail(report)).toBe(false);
    });

    it('does not accept a second one of the same name with the entry for the first', () => {
      // The second variant is tightened too. The report cannot tell the two
      // apart by name, so it prints them as one part with `count: 2`.
      const report = diffSpecs(oldSpec, bothTightened, { allow: [forOne] });
      const [change] = report.changes;
      if (change.kind !== 'model-modified') throw new Error(change.kind);
      expect(
        change.variantChanges?.map(({ kind, variant, classification }) => [kind, variant, classification]),
      ).toEqual([
        ['variant-constraints-changed', 'string', 'breaking'],
        ['variant-constraints-changed', 'string', 'breaking'],
      ]);
      expect(change.approval).toEqual({
        approved: false,
        entry: { kind: 'model-modified', name: 'PetRef' },
        parts: [{ part: { variantChanges: [{ ...named, count: 2 }] }, approved: false, approvedBy: [] }],
      });
      expect(report.approvals.unmatched).toEqual([
        {
          index: 0,
          entry: { kind: 'model-modified', name: 'PetRef' },
          part: { variantChanges: [named] },
          why: 'The change has 2 such breaking entries; the entry names 1.',
        },
      ]);
      expect(diffApprovalsFail(report)).toBe(true);

      // The printed part, with its count, approves the two.
      const forBoth: DiffApproval = { ...forOne, variantChanges: [{ ...named, count: 2 }] };
      const both = diffSpecs(oldSpec, bothTightened, { allow: [forBoth] });
      expect(both.summary).toMatchObject({ breaking: 1, approvedBreaking: 1, unapprovedBreaking: 0 });
      expect(diffApprovalsFail(both)).toBe(false);
      // And where one of the two is gone again, the entry for two is stale.
      const stale = diffSpecs(oldSpec, oneTightened, { allow: [forBoth] });
      expect(stale.summary.unapprovedBreaking).toBe(1);
      expect(stale.approvals.unmatched.map(({ why }) => why)).toEqual([
        'The change has 1 such breaking entry; the entry names 2.',
      ]);
    });

    it('counts the entries that break, not those that only changed', () => {
      // The second variant is loosened: its entry has the same name and is additive.
      const lengths = (first: number, second: number): ApiSpec => {
        const spec = baseSpec();
        spec.models.find((model) => model.name === 'PetRef')!.variants = [
          { kind: 'primitive', type: 'string', constraints: { maxLength: first } },
          { kind: 'primitive', type: 'string', constraints: { minLength: 1, maxLength: second } },
        ];
        return spec;
      };
      const report = diffSpecs(lengths(20, 20), lengths(10, 30), { allow: [forOne] });
      const [change] = report.changes;
      if (change.kind !== 'model-modified') throw new Error(change.kind);
      expect(change.variantChanges?.map(({ variant, classification }) => [variant, classification])).toEqual([
        ['string', 'breaking'],
        ['string', 'additive'],
      ]);
      expect(change.approval?.parts.map(({ part }) => part)).toEqual([{ variantChanges: [named] }]);
      expect(change.approval?.approved).toBe(true);
      expect(diffApprovalsFail(report)).toBe(false);
    });

    it('refuses the same nested entry given two times, and says how to name two', () => {
      const report = review(oldSpec, bothTightened, { allow: [{ ...forOne, variantChanges: [named, named] }] });
      expect(report.approvals.invalid).toEqual([
        {
          index: 0,
          errors: [
            'diff.allow[0].variantChanges[1] is given two times. To name two entries of the report, give `count: 2` one time.',
          ],
        },
      ]);
    });

    it('prints two literal variants of one label as one part with a count', () => {
      const literals = (values: Array<string | number>): ApiSpec => {
        const spec = baseSpec();
        spec.models.find((model) => model.name === 'PetRef')!.variants = [
          { kind: 'primitive', type: 'boolean' },
          ...values.map((value) => ({ kind: 'literal' as const, value })),
        ];
        return spec;
      };
      const open = review(literals([1, '1']), literals([]), { allow: [] });
      expect(open.changes[0].approval?.parts.map(({ part }) => part)).toEqual([
        { variantChanges: [{ kind: 'variant-removed', variant: 'literal:1', count: 2 }] },
      ]);
      const one: DiffApproval = {
        kind: 'model-modified',
        name: 'PetRef',
        variantChanges: [{ kind: 'variant-removed', variant: 'literal:1' }],
        reason,
      };
      // The entry made when the number alone was removed does not accept the string too.
      expect(diffApprovalsFail(diffSpecs(literals([1, '1']), literals(['1']), { allow: [one] }))).toBe(false);
      expect(diffApprovalsFail(diffSpecs(literals([1, '1']), literals([]), { allow: [one] }))).toBe(true);
    });
  });

  it('prints two array variants of one label, each with another limit, as one part with a count', () => {
    const arrays = (first: number, second: number): ApiSpec => {
      const spec = baseSpec();
      const items = { kind: 'primitive' as const, type: 'string' as const };
      spec.models.find((model) => model.name === 'PetRef')!.variants = [
        { kind: 'array', items, constraints: { maxItems: first } },
        { kind: 'array', items, constraints: { minItems: 1, maxItems: second } },
      ];
      return spec;
    };
    const named = { kind: 'variant-constraints-changed', variant: 'array<string>' } as const;
    const one: DiffApproval = { kind: 'model-modified', name: 'PetRef', variantChanges: [named], reason };
    expect(diffApprovalsFail(diffSpecs(arrays(10, 10), arrays(5, 10), { allow: [one] }))).toBe(false);
    const both = diffSpecs(arrays(10, 10), arrays(5, 5), { allow: [one] });
    expect(both.changes[0].approval?.parts.map(({ part }) => part)).toEqual([
      { variantChanges: [{ ...named, count: 2 }] },
    ]);
    expect(both.approvals.unmatched.map(({ why }) => why)).toEqual([
      'The change has 2 such breaking entries; the entry names 1.',
    ]);
    expect(diffApprovalsFail(both)).toBe(true);
  });

  it('names a flag below two changes of one name only where it breaks in each of them', () => {
    // An IR built by hand can hold two services whose names print alike:
    // `'S'` and a `String` object of it. The differ keeps them apart, and
    // the report prints two `operation-modified` changes for `S.getPet`.
    const getPet = (overrides: Partial<ApiSpec['services'][number]['operations'][number]>) => ({
      name: 'getPet',
      httpMethod: 'get' as const,
      path: '/pets',
      pathParams: [],
      queryParams: [],
      headerParams: [],
      response: { kind: 'primitive' as const, type: 'unknown' as const },
      responseStatusCode: 200,
      errors: [],
      injectIdempotencyKey: false,
      ...overrides,
    });
    const limit = [{ name: 'limit', type: { kind: 'primitive' as const, type: 'integer' as const }, required: false }];
    // One object for the two documents: the differ pairs the services by this value.
    const boxed = new String('S') as unknown as string;
    const twoServices = (first: Parameters<typeof getPet>[0], second: Parameters<typeof getPet>[0]): ApiSpec => ({
      ...baseSpec(),
      servers: undefined,
      baseUrl: '',
      webhooks: [],
      services: [
        { name: 'S', operations: [getPet(first)] },
        { name: boxed, operations: [getPet(second)] },
      ],
    });
    const oldSpec = twoServices({ queryParams: limit }, { queryParams: limit });
    // Day 1: the first moves its status code, the second loses a parameter.
    const day1 = twoServices({ queryParams: limit, responseStatusCode: 201 }, {});
    // Day 2: the second moves its status code too.
    const day2 = twoServices({ queryParams: limit, responseStatusCode: 201 }, { responseStatusCode: 201 });

    const open = JSON.parse(JSON.stringify(review(oldSpec, day1, { allow: [] }))) as DiffReportWithApprovals;
    const { entry, parts } = open.changes[0].approval!;
    expect(entry).toEqual({ kind: 'operation-modified', serviceName: 'S', operationName: 'getPet', count: 2 });
    expect(parts.map(({ part }) => part)).toEqual([
      { responseStatusCodeChanged: true },
      { paramChanges: [{ kind: 'param-removed', paramName: 'limit', paramLocation: 'query' }] },
    ]);

    // The flag breaks in one of the two changes. An entry for it would stand
    // for one flag now and for two when the other change moves its status
    // code too, so it names nothing: a flag is named for each change of the
    // group, or not at all.
    const flag = { ...entry, responseStatusCodeChanged: true, reason };
    const parameter = { ...entry, ...parts[1].part, reason };
    const first = review(oldSpec, day1, { allow: [flag, parameter] });
    expect(first.summary.unapprovedBreaking).toBe(2);
    expect(first.approvals.unmatched).toEqual([
      {
        index: 0,
        entry,
        part: { responseStatusCodeChanged: true },
        why: 'The part breaks in 1 of the 2 changes that the entry names; name the changes without this part.',
      },
    ]);
    expect(diffApprovalsFail(first)).toBe(true);
    // On day 2 the flag breaks in each of the two, and the entry names the two flags.
    const second = review(oldSpec, day2, { allow: [flag, parameter] });
    expect(second.approvals.unmatched).toEqual([]);
    expect(second.summary).toMatchObject({ breaking: 2, approvedBreaking: 2, unapprovedBreaking: 0 });
    // An entry without parts names the two changes, and approves them.
    expect(diffApprovalsFail(review(oldSpec, day1, { allow: [{ ...entry, reason }] }))).toBe(false);
    // Where the flag breaks in each of the two, it is a part of the group.
    const both = twoServices({ responseStatusCode: 201 }, { responseStatusCode: 201 });
    const all = review(oldSpec, both, {
      allow: [flag, { ...parameter, paramChanges: [{ ...limitRemoved, count: 2 }] }],
    });
    expect(all.approvals.unmatched).toEqual([]);
    expect(all.summary).toMatchObject({ breaking: 2, approvedBreaking: 2, unapprovedBreaking: 0 });
  });

  it('takes a name and a version as the report prints them, when a document writes one as a number', () => {
    // A YAML document can write `info.version: 1.0` and a parameter `name: 789`;
    // the report then prints the numbers `1` and `789`.
    const oldSpec = baseSpec();
    const newSpec = baseSpec();
    (oldSpec as { version: unknown }).version = 1;
    (newSpec as { version: unknown }).version = 1.1;
    const listPets = (spec: ApiSpec) => spec.services[0].operations[0];
    listPets(oldSpec).queryParams.push({
      name: 789 as unknown as string,
      type: { kind: 'primitive', type: 'string' },
      required: false,
    });

    const open = review(oldSpec, newSpec, { allow: [] });
    expect([open.oldVersion, open.newVersion]).toEqual([1, 1.1]);
    const { entry, parts } = open.changes[0].approval!;
    expect(parts.map(({ part }) => part)).toEqual([
      { paramChanges: [{ kind: 'param-removed', paramName: 789, paramLocation: 'query' }] },
    ]);
    const pasted = { ...entry, ...parts[0].part, oldVersion: 1, newVersion: 1.1, reason };
    const report = review(oldSpec, newSpec, { allow: [pasted] });
    expect(report.approvals).toEqual({ unmatched: [], invalid: [], inactive: [] });
    expect(report.summary.unapprovedBreaking).toBe(0);

    // The number is not the string of the same digits.
    const asText = review(oldSpec, newSpec, { allow: [{ ...pasted, oldVersion: '1' }] });
    expect(asText.approvals.unmatched.map(({ why }) => why)).toEqual([
      'The entry applies to the old version "1"; the old document is 1.',
    ]);
    const nameAsText = review(oldSpec, newSpec, {
      allow: [
        { ...entry, paramChanges: [{ kind: 'param-removed', paramName: '789', paramLocation: 'query' }], reason },
      ],
    });
    expect(nameAsText.summary.unapprovedBreaking).toBe(1);
    expect(nameAsText.approvals.unmatched).toHaveLength(1);
  });

  it('reads one entry that names 150,000 entries of a list', () => {
    // A list of this size must not go into the arguments of one call.
    const oldSpec = baseSpec();
    const newSpec = baseSpec();
    const pet = oldSpec.models.find((model) => model.name === 'Pet')!;
    const names = Array.from({ length: 150_000 }, (_, i) => `extra_${i}`);
    pet.fields = pet.fields.concat(
      names.map((name) => ({ name, type: { kind: 'primitive' as const, type: 'string' as const }, required: false })),
    );
    const fieldChanges = names.map((fieldName) => ({ kind: 'field-removed', fieldName }));
    const report = review(oldSpec, newSpec, {
      allow: [{ kind: 'model-modified', name: 'Pet', fieldChanges, reason }],
    });
    expect(report.approvals).toEqual({ unmatched: [], invalid: [], inactive: [] });
    expect(report.summary).toMatchObject({ breaking: 1, approvedBreaking: 1, unapprovedBreaking: 0 });
    expect(report.changes[0].approval?.parts).toHaveLength(150_000);
  });

  it('applies 50,000 entries for the 50,000 parts of one change, one lookup for each', () => {
    // An enum the SDK reads gains 50,000 values: one change with 50,000
    // parts. A match that reads each part again for each entry does
    // 2,500,000,000 steps here and does not end in the time a test has.
    const oldSpec = baseSpec();
    const newSpec = baseSpec();
    const added = Array.from({ length: 50_000 }, (_, i) => ({ name: `v${i}`, value: `v${i}` }));
    newSpec.enums[0].values = newSpec.enums[0].values.concat(added);

    const open = review(oldSpec, newSpec, { allow: [] });
    const parts = open.changes[0].approval!.parts;
    expect(parts).toHaveLength(50_000);
    expect(parts[0].part).toEqual({ valueChanges: [{ kind: 'value-added', valueName: 'v0' }] });

    const onePerPart = parts.map(({ part }) => ({ ...open.changes[0].approval!.entry, ...part, reason }));
    const each = review(oldSpec, newSpec, { allow: onePerPart });
    expect(each.approvals).toEqual({ unmatched: [], invalid: [], inactive: [] });
    expect(each.summary).toMatchObject({ breaking: 1, approvedBreaking: 1, unapprovedBreaking: 0 });

    // One entry that names the 50,000 parts, and one of them left out.
    const valueChanges = parts.map(({ part }) => (part.valueChanges as unknown[])[0]);
    const entry = { ...open.changes[0].approval!.entry, reason };
    expect(review(oldSpec, newSpec, { allow: [{ ...entry, valueChanges }] }).summary.unapprovedBreaking).toBe(0);
    const less = review(oldSpec, newSpec, { allow: [{ ...entry, valueChanges: valueChanges.slice(1) }] });
    expect(less.summary.unapprovedBreaking).toBe(1);
    expect(less.changes[0].approval!.parts.filter((part) => !part.approved)).toHaveLength(1);
  });

  it('gives the same result for the entries in any order', () => {
    const oldSpec = baseSpec();
    const newSpec = edited(
      'field removed',
      'enum value removed',
      'path changed',
      'webhook removed',
      'servers reordered',
    );
    const allow: DiffApproval[] = [
      { kind: 'model-modified', name: 'Pet', reason },
      { kind: 'enum-modified', name: 'Sort', valueChanges: [{ kind: 'value-removed', valueName: 'desc' }], reason },
      { kind: 'operation-modified', ...onOperation, pathChanged: true, reason },
      { kind: 'webhook-removed', name: 'petLost', httpMethod: 'post', reason },
      { kind: 'base-url-changed', reason },
      // One that approves nothing, and one record.
      { kind: 'model-removed', name: 'Owner', reason },
      { kind: 'service-removed', name: 'Admin', reason, approved: false },
    ];
    const outcome = (entries: DiffApproval[]) => {
      const report = diffSpecs(oldSpec, newSpec, { allow: entries });
      return {
        approved: report.changes.map((change) => change.approval?.approved ?? null),
        summary: report.summary,
        fails: diffApprovalsFail(report),
        unmatched: report.approvals.unmatched.map(({ index }) => entries[index]),
        inactive: report.approvals.inactive.map((index) => entries[index]),
        by: report.changes.map((change) =>
          (change.approval?.parts ?? []).map((part) => part.approvedBy.map(({ index }) => entries[index])),
        ),
      };
    };
    const expected = outcome(allow);
    expect(expected.summary).toMatchObject({ breaking: 5, approvedBreaking: 5, unapprovedBreaking: 0 });
    expect(expected.unmatched).toEqual([allow[5]]);
    expect(expected.inactive).toEqual([allow[6]]);
    expect(expected.fails).toBe(true);
    // Each rotation and the reverse of the list.
    for (let shift = 1; shift < allow.length; shift++) {
      expect(outcome([...allow.slice(shift), ...allow.slice(0, shift)])).toEqual(expected);
    }
    expect(outcome([...allow].reverse())).toEqual(expected);
  });
});
