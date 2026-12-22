import { expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { baseSpec } from './approvals-matrix.js';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';

const operation = 'POST /pets';
const kind = 'request-body-changed';
const pointer = '/paths/~1pets/post/requestBody/content/application~1json/schema/properties/name/format';
const reason = 'The service has always required an email address.';
const rule = { operation, kind, pointer, reason };
const format = { operation, kind, newPointer: pointer, classification: 'breaking' };
const limit = { ...format, newPointer: pointer.replace('name/format', 'tag/maxLength') };

it('approves a single keyword without hiding adjacent breaks', () => {
  const result = reviewWireChanges([format, limit], [rule]);
  expect(result).toMatchObject({
    failed: true,
    approvedBreaking: 1,
    unapprovedBreaking: 1,
    changes: [{ approval: { index: 0, reason } }, { approval: null }],
    approvals: { invalid: [], unmatched: [] },
  });
  expect(reviewWireChanges([format], [rule]).failed).toBe(false);
  expect(reviewWireChanges([format], undefined)).toMatchObject({
    failed: true,
    approvals: null,
    unapprovedBreaking: 1,
  });
  expect(reviewWireChanges([], [])).toMatchObject({ failed: false, approvals: { invalid: [], unmatched: [] } });
});

it('accepts a removal by its old pointer and rejects stale pointers on modifications', () => {
  const removal = { operation, kind, oldPointer: pointer, classification: 'breaking' };
  expect(reviewWireChanges([removal], [rule]).failed).toBe(false);
  expect(reviewWireChanges([{ ...removal, ...limit }], [rule]).failed).toBe(true);
});

it('rejects broad, duplicate or stale approvals even on otherwise successful comparisons', () => {
  for (const change of [
    { ...format, operation: 'POST /other' },
    { ...format, kind: 'parameter-changed' },
    { ...format, classification: 'additive' },
    { ...format, newPointer: undefined },
  ]) {
    expect(reviewWireChanges([change], [rule])).toMatchObject({
      failed: true,
      approvedBreaking: 0,
      approvals: { unmatched: [0] },
    });
  }
  expect(reviewWireChanges([format, format], [rule])).toMatchObject({
    failed: true,
    approvedBreaking: 0,
    unapprovedBreaking: 2,
  });
  expect(reviewWireChanges([format], [rule, rule]).failed).toBe(true);
  expect(reviewWireChanges([], [rule]).failed).toBe(true);
});

it('validates the exact entry shape and JSON Pointer escapes', () => {
  for (const rules of [
    null,
    rule,
    [null],
    [{}],
    [{ ...rule, extra: 1 }],
    [{ ...rule, reason: '  ' }],
    [{ ...rule, pointer: 'name' }],
    [{ ...rule, pointer: '/bad~' }],
  ]) {
    const reviewed = reviewWireChanges([], rules);
    expect(reviewed.failed).toBe(true);
    expect(reviewed.approvals?.invalid).toHaveLength(1);
  }
});

it('keeps a shared wire list separate from programmatic SDK approval validation', () => {
  const spec = baseSpec();
  expect(diffSpecs(spec, spec, { allow: [], wireAllow: [] })).toEqual(diffSpecs(spec, spec, { allow: [] }));
  const options = {
    get wireAllow(): never {
      throw new Error('HTTP approvals should not be read');
    },
  };
  expect(diffSpecs(spec, spec, options)).toEqual(diffSpecs(spec, spec));
});

it('rejects invalid or stale optional site selectors', () => {
  for (const selector of [{ status: 200 }, { header: ' ' }, { parameter: undefined }]) {
    expect(reviewWireChanges([format], [{ ...rule, ...selector }]).approvals?.invalid).toHaveLength(1);
  }
  expect(reviewWireChanges([format], [{ ...rule, status: '200' }]).approvals?.unmatched).toEqual([0]);
});
