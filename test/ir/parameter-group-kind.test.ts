import { describe, it, expect } from 'vitest';
import { isBodyGroupMember } from '../../src/ir/parameter-group-kind.js';
import type { Operation, Parameter, ParameterGroup } from '../../src/ir/types.js';

/**
 * G29 (follow-up of #822 and #826): `ParameterGroup.kind` says whether the
 * members of a group are parameters of the operation or fields of the
 * request body. `isBodyGroupMember` is the one reader of that key.
 *
 * Before, only the objects told the two kinds apart: a member that is the
 * same object as a parameter of the operation is a parameter. An IR that was
 * written to JSON and read again does not share its objects, so each member
 * was then read as a field of the body.
 */

const string = { kind: 'primitive' as const, type: 'string' as const };
const param = (name: string): Parameter => ({ name, type: string, required: false });

function operation(lists: Partial<Operation>, parameterGroups: ParameterGroup[]): Operation {
  return {
    name: 'createPet',
    httpMethod: 'post',
    path: '/pets',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'primitive', type: 'unknown' },
    errors: [],
    injectIdempotencyKey: false,
    ...lists,
    parameterGroups,
  };
}

const group = (kind: ParameterGroup['kind'] | undefined, members: Parameter[]): ParameterGroup => ({
  name: 'lookup',
  ...(kind === undefined ? {} : { kind }),
  optional: false,
  variants: [{ name: 'by', parameters: members }],
});

const reread = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** The answer for each member of each group of `op`, in order. */
const answers = (op: Operation): boolean[] =>
  (op.parameterGroups ?? []).flatMap((g) =>
    g.variants.flatMap((v) => v.parameters.map((member) => isBodyGroupMember(op, g, member))),
  );

const LISTS: [string, (p: Parameter) => Partial<Operation>][] = [
  ['pathParams', (p) => ({ pathParams: [p] })],
  ['queryParams', (p) => ({ queryParams: [p] })],
  ['bodyOwnedQueryParams', (p) => ({ bodyOwnedQueryParams: [p] })],
  ['headerParams', (p) => ({ headerParams: [p] })],
  ['cookieParams', (p) => ({ cookieParams: [p] })],
];

describe('#g29: isBodyGroupMember', () => {
  it('reads each member of a group with the kind `body` as a field of the body', () => {
    const q = param('q');
    // The member is the same object as a query parameter, and the key still gives the answer.
    const op = operation({ queryParams: [q] }, [group('body', [q, param('breed')])]);
    expect(answers(op)).toEqual([true, true]);
    expect(answers(reread(op))).toEqual([true, true]);
  });

  it('reads each member of a group with the kind `parameter` as a parameter', () => {
    const q = param('q');
    // `stray` is in no parameter list of the operation, and the key still gives the answer.
    const op = operation({ queryParams: [q] }, [group('parameter', [q, param('stray')])]);
    expect(answers(op)).toEqual([false, false]);
    expect(answers(reread(op))).toEqual([false, false]);
  });

  it.each(LISTS)('reads the objects when the group has no kind: a member that %s holds', (_list, lists) => {
    const listed = param('id');
    const op = operation(lists(listed), [group(undefined, [listed, param('id')])]);
    // The second member has the name of the parameter, and is an object of its own.
    expect(answers(op)).toEqual([false, true]);
  });

  it('reads each member of a group without a kind as a field of the body, after a trip through JSON', () => {
    const q = param('q');
    const op = operation({ queryParams: [q] }, [group(undefined, [q])]);
    expect(answers(op)).toEqual([false]);
    expect(answers(reread(op))).toEqual([true]);
  });

  it('reads a group with a kind that is not one of the two as a group without a kind', () => {
    const q = param('q');
    const op = operation({ queryParams: [q] }, [group('query' as ParameterGroup['kind'], [q, param('breed')])]);
    expect(answers(op)).toEqual([false, true]);
  });

  it('gives each group of one operation its own answer', () => {
    // The two groups have a member `breed`. One is the query parameter, and one is the field.
    const breed = param('breed');
    const op = operation({ queryParams: [breed] }, [group('parameter', [breed]), group('body', [param('breed')])]);
    expect(answers(op)).toEqual([false, true]);
    expect(answers(reread(op))).toEqual([false, true]);
  });
});
