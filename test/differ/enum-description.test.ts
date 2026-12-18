import { describe, it, expect } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { documentTypes, sameShape } from '../../src/differ/shapes.js';
import type { ApiSpec, Enum, Operation } from '../../src/ir/types.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Issue #351: `Enum.description` is documentation, not shape. A change to it
 * is reported as text — an additive `descriptionChanged` on the owning
 * `enum-modified` change, with both sides — the same as a changed model,
 * field, operation or parameter description, so it is never breaking; and
 * two enums that differ only in it are one shape to the body comparison that
 * reads an enum ref through to its values.
 */

const petStatus: Enum = {
  name: 'PetStatus',
  description: 'Whether the pet can be bought.',
  values: [
    { name: 'AVAILABLE', value: 'available' },
    { name: 'SOLD', value: 'sold' },
  ],
};

const getPetStatus: Operation = {
  name: 'getPetStatus',
  httpMethod: 'get',
  path: '/pets/{id}/status',
  pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
  queryParams: [{ name: 'status', type: { kind: 'enum', name: 'PetStatus' }, required: false }],
  headerParams: [],
  response: { kind: 'enum', name: 'PetStatus' },
  errors: [],
  injectIdempotencyKey: false,
};

function spec(enums: Enum[]): ApiSpec {
  return {
    name: 'Pets',
    version: '1',
    baseUrl: '',
    services: [{ name: 'Pets', operations: [getPetStatus] }],
    models: [],
    enums,
    sdk: defaultSdkBehavior(),
  };
}

const textOnly = { added: 0, removed: 0, modified: 1, breaking: 0, additive: 1, behaviorChanges: 0 };

describe('diff — enum descriptions (issue #351)', () => {
  it('reports an enum whose only change is its description as additive, with both sides, and mirrors nothing', () => {
    const report = diffSpecs(spec([petStatus]), spec([{ ...petStatus, description: 'Whether it can be bought.' }]));
    expect(report.changes).toEqual([
      {
        kind: 'enum-modified',
        name: 'PetStatus',
        valueChanges: [],
        deprecatedChanged: false,
        descriptionChanged: true,
        oldDescription: 'Whether the pet can be bought.',
        newDescription: 'Whether it can be bought.',
        classification: 'additive',
      },
    ]);
    expect(report.behaviorChanges).toEqual([]);
    expect(report.summary).toEqual(textOnly);
  });

  it('carries only the side that has a description: appearing and disappearing', () => {
    const { description: _text, ...bare } = petStatus;
    const appeared = diffSpecs(spec([bare]), spec([petStatus])).changes;
    expect(appeared).toEqual([
      {
        kind: 'enum-modified',
        name: 'PetStatus',
        valueChanges: [],
        deprecatedChanged: false,
        descriptionChanged: true,
        newDescription: 'Whether the pet can be bought.',
        classification: 'additive',
      },
    ]);
    const disappeared = diffSpecs(spec([petStatus]), spec([bare])).changes;
    expect(disappeared).toEqual([
      {
        kind: 'enum-modified',
        name: 'PetStatus',
        valueChanges: [],
        deprecatedChanged: false,
        descriptionChanged: true,
        oldDescription: 'Whether the pet can be bought.',
        classification: 'additive',
      },
    ]);
  });

  it('still reports a value change beside a description change, which the text leaves breaking', () => {
    const narrowed: Enum = {
      ...petStatus,
      description: 'Whether it can be bought.',
      values: [{ name: 'AVAILABLE', value: 'available' }],
    };
    const report = diffSpecs(spec([petStatus]), spec([narrowed]));
    expect(report.changes).toEqual([
      {
        kind: 'enum-modified',
        name: 'PetStatus',
        valueChanges: [{ kind: 'value-removed', valueName: 'SOLD', classification: 'breaking' }],
        deprecatedChanged: false,
        descriptionChanged: true,
        oldDescription: 'Whether the pet can be bought.',
        newDescription: 'Whether it can be bought.',
        classification: 'breaking',
      },
    ]);
    // The text is no part of what breaks: the removed value alone is.
    expect(report.summary).toMatchObject({ breaking: 1, additive: 0 });
  });

  it('two enums that differ only in description are one shape to the body comparison', () => {
    const shapes = {
      old: documentTypes(spec([petStatus])),
      new: documentTypes(spec([{ ...petStatus, name: 'Status', description: 'Whether it can be bought.' }])),
    };
    expect(sameShape({ kind: 'enum', name: 'PetStatus' }, { kind: 'enum', name: 'Status' }, shapes)).toBe(true);
  });
});
