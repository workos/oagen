import { describe, it, expect } from 'vitest';
import { buildConceptualRollup, highestSeverity, summarizeConceptualChanges } from '../../src/compat/concepts.js';
import type { ConceptualChange } from '../../src/compat/concepts.js';
import type { CompatDiffResult } from '../../src/compat/differ.js';
import type { ClassifiedChange } from '../../src/compat/classify.js';

function makeChange(overrides: Partial<ClassifiedChange>): ClassifiedChange {
  return {
    category: 'parameter_renamed',
    severity: 'breaking',
    symbol: 'Auth.check',
    conceptualChangeId: 'chg_param_rename',
    provenance: 'unknown',
    old: { parameter: 'resourceId' },
    new: { parameter: 'resourceTarget' },
    message: 'Parameter renamed',
    ...overrides,
  };
}

function makeDiff(changes: ClassifiedChange[]): CompatDiffResult {
  let breaking = 0,
    softRisk = 0,
    additive = 0;
  for (const c of changes) {
    if (c.severity === 'breaking') breaking++;
    else if (c.severity === 'soft-risk') softRisk++;
    else additive++;
  }
  return { changes, summary: { breaking, softRisk, additive } };
}

describe('buildConceptualRollup', () => {
  it('groups identical conceptualChangeId across languages', () => {
    const phpDiff = makeDiff([makeChange({ severity: 'breaking' })]);
    const goDiff = makeDiff([makeChange({ severity: 'soft-risk' })]);
    const pyDiff = makeDiff([makeChange({ severity: 'breaking' })]);

    const rollup = buildConceptualRollup([
      { diff: phpDiff, language: 'php' },
      { diff: goDiff, language: 'go' },
      { diff: pyDiff, language: 'python' },
    ]);
    expect(rollup.conceptualChanges).toHaveLength(1);
    expect(rollup.conceptualChanges[0].impact).toEqual({
      php: 'breaking',
      go: 'soft-risk',
      python: 'breaking',
    });
  });

  it('keeps different conceptual changes separate', () => {
    const diff = makeDiff([
      makeChange({ conceptualChangeId: 'chg_a' }),
      makeChange({ conceptualChangeId: 'chg_b', symbol: 'Other.method' }),
    ]);
    const rollup = buildConceptualRollup([{ diff, language: 'php' }]);
    expect(rollup.conceptualChanges).toHaveLength(2);
  });

  it('handles empty input', () => {
    const rollup = buildConceptualRollup([]);
    expect(rollup.conceptualChanges).toEqual([]);
  });

  // Follow-up of #1079. Before: the severity of the later change replaced
  // the severity of the earlier change, so a breaking change of a language
  // became soft-risk when a soft-risk change with the same ID came after it.
  describe('a language that has two changes with one ID', () => {
    const SEVERITIES = ['additive', 'soft-risk', 'breaking'] as const;
    const pairs = SEVERITIES.flatMap((first, i) =>
      SEVERITIES.map((second, j) => ({ first, second, higher: SEVERITIES[Math.max(i, j)] })),
    );

    it.each(pairs)('two results of php, $first then $second: php is $higher', ({ first, second, higher }) => {
      const rollup = buildConceptualRollup([
        { diff: makeDiff([makeChange({ severity: first })]), language: 'php' },
        { diff: makeDiff([makeChange({ severity: second })]), language: 'php' },
      ]);
      expect(rollup.conceptualChanges).toHaveLength(1);
      expect(rollup.conceptualChanges[0].impact).toEqual({ php: higher });
      expect(highestSeverity(rollup.conceptualChanges[0])).toBe(higher);
    });

    it.each(pairs)('one result with two changes, $first then $second: php is $higher', ({ first, second, higher }) => {
      const diff = makeDiff([makeChange({ severity: first }), makeChange({ severity: second })]);
      const rollup = buildConceptualRollup([
        { diff, language: 'php' },
        { diff: makeDiff([makeChange({ severity: 'additive' })]), language: 'go' },
      ]);
      expect(rollup.conceptualChanges).toHaveLength(1);
      expect(rollup.conceptualChanges[0].impact).toEqual({ php: higher, go: 'additive' });
    });

    it('counts the breaking change of the first result in the summary', () => {
      const rollup = buildConceptualRollup([
        { diff: makeDiff([makeChange({ severity: 'breaking' })]), language: 'php' },
        { diff: makeDiff([makeChange({ severity: 'soft-risk' })]), language: 'php' },
        { diff: makeDiff([makeChange({ severity: 'soft-risk' })]), language: 'go' },
      ]);
      expect(rollup.conceptualChanges[0].impact).toEqual({ php: 'breaking', go: 'soft-risk' });
      expect(summarizeConceptualChanges(rollup)).toEqual({ breaking: 1, softRisk: 0, additive: 0 });
    });

    it('keeps the severity of each language when the languages are different', () => {
      const rollup = buildConceptualRollup([
        { diff: makeDiff([makeChange({ severity: 'breaking' })]), language: 'php' },
        { diff: makeDiff([makeChange({ severity: 'soft-risk' })]), language: 'go' },
        { diff: makeDiff([makeChange({ severity: 'additive' })]), language: 'node' },
      ]);
      expect(rollup.conceptualChanges[0].impact).toEqual({ php: 'breaking', go: 'soft-risk', node: 'additive' });
    });

    it('keeps two changes of one language apart when their IDs are different', () => {
      const diff = makeDiff([
        makeChange({ conceptualChangeId: 'chg_a', severity: 'breaking' }),
        makeChange({ conceptualChangeId: 'chg_b', severity: 'soft-risk' }),
      ]);
      const rollup = buildConceptualRollup([{ diff, language: 'php' }]);
      expect(rollup.conceptualChanges.map((c) => c.impact)).toEqual([{ php: 'breaking' }, { php: 'soft-risk' }]);
    });
  });

  it('handles no changes in any language', () => {
    const rollup = buildConceptualRollup([
      { diff: makeDiff([]), language: 'php' },
      { diff: makeDiff([]), language: 'go' },
    ]);
    expect(rollup.conceptualChanges).toEqual([]);
  });
});

describe('highestSeverity', () => {
  it('returns breaking when any language is breaking', () => {
    const change: ConceptualChange = {
      id: 'test',
      symbol: 'Auth.check',
      category: 'parameter_renamed',
      impact: { php: 'breaking', go: 'soft-risk', python: 'additive' },
      message: '',
      old: {},
      new: {},
    };
    expect(highestSeverity(change)).toBe('breaking');
  });

  it('returns soft-risk when no breaking but some soft-risk', () => {
    const change: ConceptualChange = {
      id: 'test',
      symbol: 'Auth.check',
      category: 'parameter_renamed',
      impact: { go: 'soft-risk', node: 'additive' },
      message: '',
      old: {},
      new: {},
    };
    expect(highestSeverity(change)).toBe('soft-risk');
  });

  it('returns additive when all additive', () => {
    const change: ConceptualChange = {
      id: 'test',
      symbol: 'Auth.check',
      category: 'symbol_added',
      impact: { php: 'additive', go: 'additive' },
      message: '',
      old: {},
      new: {},
    };
    expect(highestSeverity(change)).toBe('additive');
  });
});

describe('summarizeConceptualChanges', () => {
  it('counts by highest severity', () => {
    const rollup = {
      conceptualChanges: [
        {
          id: 'a',
          symbol: 'A',
          category: 'parameter_renamed' as const,
          impact: { php: 'breaking' as const },
          message: '',
          old: {},
          new: {},
        },
        {
          id: 'b',
          symbol: 'B',
          category: 'default_value_changed' as const,
          impact: { go: 'soft-risk' as const },
          message: '',
          old: {},
          new: {},
        },
        {
          id: 'c',
          symbol: 'C',
          category: 'symbol_added' as const,
          impact: { node: 'additive' as const },
          message: '',
          old: {},
          new: {},
        },
      ],
    };
    const summary = summarizeConceptualChanges(rollup);
    expect(summary).toEqual({ breaking: 1, softRisk: 1, additive: 1 });
  });
});
