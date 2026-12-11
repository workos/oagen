import { describe, it, expect, beforeAll } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffApprovalsFail } from '../../src/differ/approvals.js';
import {
  CHANGE_SCHEMA,
  ENUM_MODIFIED,
  MODEL_MODIFIED,
  OPERATION_MODIFIED,
  RECEIVED_REQUEST,
  SERVER_MODIFIED,
  recordedBreakingParts,
} from '../../src/differ/breaking-parts.js';
import type { Change, DiffApproval, DiffReport, DiffReportWithApprovals } from '../../src/differ/types.js';
import { MUTATIONS, matrixPairs, type MatrixPair } from './approvals-matrix.js';

/**
 * The generated table for the approvals of `oagen diff` (#754): each rule
 * holds for each pair of `matrixPairs`, not for cases picked by hand.
 *
 * (a) Without an `allow` list the report is the one `diffSpecs(old, new)`
 *     gives, and with one the changes are the same but for `approval`.
 * (b) "Approved" never holds for a change that has an uncovered breaking
 *     part: with one covering entry removed, the run fails.
 * (c) The breaking parts the differ records for a change are not empty
 *     exactly when the change is `breaking`.
 */

interface Row extends MatrixPair {
  report: DiffReport;
  /** The report with an empty `allow` list: each breaking change says what an entry must name. */
  open: DiffReportWithApprovals;
}

const run = (row: MatrixPair, allow: unknown[]): DiffReportWithApprovals =>
  diffSpecs(row.oldSpec, row.newSpec, { allow: allow as DiffApproval[] });

/** One entry for each distinct part of each breaking change, built from what the report prints. */
function entryPerPart(open: DiffReportWithApprovals): Array<Record<string, unknown>> {
  const entries = new Map<string, Record<string, unknown>>();
  for (const change of open.changes) {
    for (const { part } of change.approval?.parts ?? []) {
      const entry = { ...change.approval!.entry, ...part, reason: 'Accepted for this test.' };
      entries.set(JSON.stringify(entry), entry);
    }
  }
  return [...entries.values()];
}

/** One entry for each breaking change, without parts. */
function entryPerChange(open: DiffReportWithApprovals): Array<Record<string, unknown>> {
  const entries = new Map<string, Record<string, unknown>>();
  for (const change of open.changes) {
    if (!change.approval) continue;
    const entry = { ...change.approval.entry, reason: 'Accepted for this test.' };
    entries.set(JSON.stringify(entry), entry);
  }
  return [...entries.values()];
}

const approvedFlags = (report: DiffReportWithApprovals): Array<boolean | null> =>
  report.changes.map((change) => change.approval?.approved ?? null);

describe('diff approvals — generated table', () => {
  let rows: Row[];

  beforeAll(() => {
    rows = matrixPairs().map((pair) => ({
      ...pair,
      report: diffSpecs(pair.oldSpec, pair.newSpec),
      open: run(pair, []),
    }));
  });

  it('has a pair for each edit in both directions, and seeded pairs of edits', () => {
    expect(rows.length).toBeGreaterThanOrEqual(MUTATIONS.length * 2 + 400);
    const breaking = rows.filter((row) => row.report.summary.breaking > 0);
    expect(breaking.length).toBeGreaterThan(rows.length / 2);
    // Some pairs have no breaking change, so the additive side is in the table too.
    expect(rows.length - breaking.length).toBeGreaterThan(50);
  });

  it('(a) gives the same report without an allow list, and the same changes with one', () => {
    for (const row of rows) {
      const withoutList = diffSpecs(row.oldSpec, row.newSpec, {});
      expect(withoutList, row.name).toEqual(row.report);
      expect(JSON.stringify(withoutList), row.name).toBe(JSON.stringify(row.report));
      expect(withoutList, row.name).not.toHaveProperty('approvals');

      // With a list, each change is the same object but for `approval`, which
      // is its last key and is on the breaking changes only.
      const stripped = row.open.changes.map((change) => {
        const { approval, ...rest } = change;
        expect(approval !== undefined, row.name).toBe(change.classification === 'breaking');
        if (approval) expect(Object.keys(change).at(-1), row.name).toBe('approval');
        return rest;
      });
      expect(JSON.stringify(stripped), row.name).toBe(JSON.stringify(row.report.changes));
      expect(row.open.behaviorChanges, row.name).toEqual(row.report.behaviorChanges);
      expect(row.open.summary, row.name).toEqual({
        ...row.report.summary,
        approvedBreaking: 0,
        unapprovedBreaking: row.report.summary.breaking,
      });
      expect(diffApprovalsFail(row.open), row.name).toBe(row.report.summary.breaking > 0);
    }
  });

  it('(c) records breaking parts for a change exactly when the change is breaking', () => {
    let breaking = 0;
    const check = (change: Change, where: string): void => {
      const recorded = recordedBreakingParts(change);
      if (change.classification === 'breaking') {
        breaking++;
        expect(recorded?.length ?? 0, `${where}: ${change.kind}`).toBeGreaterThan(0);
      } else {
        expect(recorded?.length ?? 0, `${where}: ${change.kind}`).toBe(0);
      }
      // The server changes of an operation are changes of their own.
      if (change.kind === 'operation-modified') for (const nested of change.serverChanges) check(nested, where);
    };
    for (const row of rows) for (const change of row.report.changes) check(change, row.name);
    expect(breaking).toBeGreaterThan(1000);

    // And the report prints each breaking change with at least one part.
    for (const row of rows) {
      for (const change of row.open.changes) {
        if (change.approval) expect(change.approval.parts.length, row.name).toBeGreaterThan(0);
      }
    }
  });

  for (const [label, entriesOf] of [
    ['one entry for each part', entryPerPart],
    ['one entry for each change', entryPerChange],
  ] as const) {
    it(`(b) approves each breaking change with ${label}, and fails with one of them removed`, () => {
      let removals = 0;
      for (const row of rows) {
        const entries = entriesOf(row.open);
        const all = run(row, entries);
        expect(all.approvals, row.name).toEqual({ unmatched: [], invalid: [], inactive: [] });
        expect(all.summary.approvedBreaking, row.name).toBe(row.report.summary.breaking);
        expect(all.summary.unapprovedBreaking, row.name).toBe(0);
        expect(all.summary.breaking, row.name).toBe(row.report.summary.breaking);
        expect(diffApprovalsFail(all), row.name).toBe(false);
        for (const change of all.changes) {
          if (!change.approval) continue;
          expect(change.approval.approved, row.name).toBe(true);
          for (const part of change.approval.parts) expect(part.approvedBy.length, row.name).toBeGreaterThan(0);
        }

        // In another order, the same changes are approved.
        expect(approvedFlags(run(row, [...entries].reverse())), row.name).toEqual(approvedFlags(all));

        // Each entry covers a part no other entry covers, so the run without
        // it has a change that is not approved.
        for (let skip = 0; skip < entries.length; skip++) {
          const less = run(
            row,
            entries.filter((_, i) => i !== skip),
          );
          removals++;
          expect(
            less.summary.unapprovedBreaking,
            `${row.name} without ${JSON.stringify(entries[skip])}`,
          ).toBeGreaterThan(0);
          expect(diffApprovalsFail(less), row.name).toBe(true);
          expect(less.approvals.unmatched, row.name).toEqual([]);
        }
      }
      expect(removals).toBeGreaterThan(1000);
    });
  }

  it('has each kind that can break, each part flag and each list of parts', () => {
    const kinds = new Set<string>();
    const names = new Map<string, Set<string>>();
    const nested = new Set<string>();
    for (const row of rows) {
      for (const change of row.open.changes) {
        if (!change.approval) continue;
        kinds.add(change.kind);
        const seen = names.get(change.kind) ?? new Set<string>();
        names.set(change.kind, seen);
        for (const { part } of change.approval.parts) {
          for (const [key, value] of Object.entries(part)) {
            seen.add(key);
            // What sits below a list entry: `serverChanges` → `variableChanges`.
            if (!Array.isArray(value)) continue;
            const { kind, ...rest } = value[0] as Record<string, unknown>;
            for (const [below, items] of Object.entries(rest)) {
              if (Array.isArray(items)) nested.add(`${key}.${String(kind)}.${below}`);
            }
            if (key === 'serverChanges') nested.add(`${key}.${String(kind)}`);
          }
        }
      }
    }

    const breakingKinds = (Object.keys(CHANGE_SCHEMA) as Change['kind'][]).filter((kind) => CHANGE_SCHEMA[kind].breaks);
    expect([...kinds].sort()).toEqual([...breakingKinds].sort());
    expect(breakingKinds).toHaveLength(20);

    const partNames = (schema: { flags: readonly string[]; lists: Record<string, unknown> }): string[] =>
      [...schema.flags, ...Object.keys(schema.lists)].sort();
    expect([...names.get('operation-modified')!].sort()).toEqual(partNames(OPERATION_MODIFIED));
    expect([...names.get('model-modified')!].sort()).toEqual(partNames(MODEL_MODIFIED));
    expect([...names.get('enum-modified')!].sort()).toEqual(partNames(ENUM_MODIFIED));
    expect([...names.get('server-modified')!].sort()).toEqual(partNames(SERVER_MODIFIED));
    expect([...names.get('webhook-modified')!].sort()).toEqual(partNames(RECEIVED_REQUEST));
    expect([...names.get('callback-modified')!].sort()).toEqual(partNames(RECEIVED_REQUEST));
    // The server changes of an operation, each kind that can break, and the
    // variable changes below a `server-modified` one.
    expect([...nested].sort()).toEqual([
      'serverChanges.base-url-changed',
      'serverChanges.server-modified',
      'serverChanges.server-modified.variableChanges',
      'serverChanges.server-removed',
    ]);
    // Each nested kind the schema says can break is a breaking part of the
    // table at least one time: the schema does not say "can break" of a
    // kind that no edit can make break.
    const seenKinds = new Map<string, Set<string>>();
    const note = (owner: string, part: Record<string, unknown>): void => {
      for (const [list, value] of Object.entries(part)) {
        if (!Array.isArray(value)) continue;
        const { kind, ...rest } = value[0] as Record<string, unknown>;
        const key = `${owner}.${list}`;
        if (typeof kind === 'string') seenKinds.set(key, (seenKinds.get(key) ?? new Set()).add(kind));
        note(`${owner}.${list}.${String(kind)}`, rest);
      }
    };
    for (const row of rows) {
      for (const change of row.open.changes) {
        for (const { part } of change.approval?.parts ?? []) note(change.kind, part);
      }
    }
    const breakingKindsOf = (list: { kinds?: Record<string, { breaks: boolean }> }): string[] =>
      Object.entries(list.kinds!)
        .filter(([, schema]) => schema.breaks)
        .map(([kind]) => kind)
        .sort();
    const seenOf = (key: string): string[] => [...(seenKinds.get(key) ?? [])].sort();
    expect(seenOf('model-modified.fieldChanges')).toEqual(breakingKindsOf(MODEL_MODIFIED.lists.fieldChanges));
    expect(seenOf('model-modified.variantChanges')).toEqual(breakingKindsOf(MODEL_MODIFIED.lists.variantChanges));
    expect(seenOf('enum-modified.valueChanges')).toEqual(breakingKindsOf(ENUM_MODIFIED.lists.valueChanges));
    expect(seenOf('operation-modified.paramChanges')).toEqual(breakingKindsOf(OPERATION_MODIFIED.lists.paramChanges));
    expect(seenOf('operation-modified.responseHeaderChanges')).toEqual(
      breakingKindsOf(OPERATION_MODIFIED.lists.responseHeaderChanges),
    );
    expect(seenOf('operation-modified.serverChanges')).toEqual(breakingKindsOf(OPERATION_MODIFIED.lists.serverChanges));
    expect(seenOf('webhook-modified.paramChanges')).toEqual(breakingKindsOf(RECEIVED_REQUEST.lists.paramChanges));
    expect(seenOf('callback-modified.paramChanges')).toEqual(breakingKindsOf(RECEIVED_REQUEST.lists.paramChanges));
    expect(seenOf('server-modified.variableChanges')).toEqual(breakingKindsOf(SERVER_MODIFIED.lists.variableChanges));
    expect(seenOf('operation-modified.serverChanges.server-modified.variableChanges')).toEqual(
      breakingKindsOf(SERVER_MODIFIED.lists.variableChanges),
    );

    // A change that has no smaller part prints the one part `{}`.
    for (const kind of ['model-removed', 'base-url-changed', 'security-scheme-modified']) {
      expect([...names.get(kind)!], kind).toEqual([]);
    }
  });

  it('names two entries of one list that share kind and keys with their count', () => {
    const row = rows.find((candidate) => candidate.name === 'base → two variants of one label limited')!;
    expect(row.open.changes.map((change) => change.approval)).toEqual([
      {
        approved: false,
        entry: { kind: 'model-modified', name: 'PetRef' },
        parts: [
          {
            part: { variantChanges: [{ kind: 'variant-constraints-changed', variant: 'string', count: 2 }] },
            approved: false,
            approvedBy: [],
          },
        ],
      },
    ]);
    // Each of the two alone has no count.
    for (const name of ['base → variant limit tightened', 'base → second variant of the same label limited']) {
      const alone = rows.find((candidate) => candidate.name === name)!;
      expect(alone.open.changes[0].approval?.parts.map(({ part }) => part)).toEqual([
        { variantChanges: [{ kind: 'variant-constraints-changed', variant: 'string' }] },
      ]);
    }
  });

  it('names two changes that share kind and keys, for a server template declared twice, with their count', () => {
    const row = rows.find((candidate) => candidate.name === 'server declared twice → both moved')!;
    const modified = row.open.changes.filter((change) => change.kind === 'server-modified');
    // Each of the two prints the same approval: the name stands for both.
    const approval = {
      approved: false,
      entry: { kind: 'server-modified', url: 'https://{shard}.example.net', count: 2 },
      parts: [
        {
          part: { variableChanges: [{ kind: 'variable-default-changed', variableName: 'shard', count: 2 }] },
          approved: false,
          approvedBy: [],
        },
      ],
    };
    expect(modified.map((change) => change.approval)).toEqual([approval, approval]);
    const entry = { ...approval.entry, ...approval.parts[0].part, reason: 'Accepted for this test.' };
    expect(entryPerPart(row.open)).toEqual([entry]);
    const all = run(row, [entry]);
    expect(all.changes.filter((change) => change.approval?.approved)).toHaveLength(2);
    expect(all.summary).toMatchObject({ breaking: 2, approvedBreaking: 2, unapprovedBreaking: 0 });
    expect(diffApprovalsFail(all)).toBe(false);

    // An entry for one such change, or for one such variable change, names
    // another number of things, so it approves nothing.
    const { count: _count, ...one } = entry;
    const single = run(row, [one]);
    expect(single.summary.unapprovedBreaking).toBe(2);
    expect(single.approvals.unmatched.map(({ why }) => why)).toEqual([
      'The report has 2 such breaking changes; the entry names 1.',
    ]);
    const below = run(row, [
      { ...entry, variableChanges: [{ kind: 'variable-default-changed', variableName: 'shard' }] },
    ]);
    expect(below.summary.unapprovedBreaking).toBe(2);
    expect(below.approvals.unmatched.map(({ why }) => why)).toEqual([
      'The change has 2 such breaking entries; the entry names 1.',
    ]);
  });
});
