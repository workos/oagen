import { describe, it, expect } from 'vitest';
import { responseChanges } from '../../src/differ/wire-responses.js';

const ok = { 200: { description: 'OK' } };
const error = { description: 'Denied', content: { 'application/json': { schema: { type: 'string' } } } };

describe('error statuses on the wire (#939)', () => {
  it.each(['403', '500', '4XX', '5XX'])('classifies withdrawing and introducing a %s', (status) => {
    const responses = { ...ok, [status]: error };
    expect(responseChanges({}, responses, {}, ok, 'response')).toEqual([
      { kind: 'response-removed', status, classification: 'additive' },
    ]);
    // A client reads a status that it does not recognize as the x00 of its class (#968).
    expect(responseChanges({}, ok, {}, responses, 'response')).toEqual([
      { kind: 'response-added', status, classification: 'additive' },
    ]);
    // The client sends webhook acknowledgements, so removing an accepted code still breaks.
    expect(responseChanges({}, responses, {}, ok, 'request')).toEqual([
      { kind: 'response-removed', status, classification: 'breaking' },
    ]);
    expect(responseChanges({}, ok, {}, responses, 'request')).toEqual([
      { kind: 'response-added', status, classification: 'additive' },
    ]);
  });

  it.each(['201', '3XX', 'default'])('keeps removal of a %s response breaking', (status) => {
    expect(responseChanges({}, { ...ok, [status]: { description: 'Other' } }, {}, ok, 'response')).toEqual([
      { kind: 'response-removed', status, classification: 'breaking' },
    ]);
  });

  it.each(['4XX', 'default'])('uses the %s fallback that now applies', (fallback) => {
    const base = { ...ok, [fallback]: error };
    expect(responseChanges({}, { ...base, 403: error }, {}, base, 'response')).toEqual([]);
    const different = {
      ...base,
      [fallback]: { description: 'Denied', content: { 'application/json': { schema: { type: 'integer' } } } },
    };
    expect(responseChanges({}, { ...different, 403: error }, {}, different, 'response')).toEqual([
      { kind: 'response-body-changed', status: '403', classification: 'breaking' },
    ]);
  });
});

describe('a new error status on the wire (#968)', () => {
  const json = (schema: unknown, headers?: object) => ({
    description: 'Error',
    content: { 'application/json': { schema } },
    ...(headers && { headers }),
  });
  const message = (type: string) => ({ type: 'object', required: ['message'], properties: { message: { type } } });
  const problem = json(message('string'));
  const other = json(message('integer'));
  const bare = { description: 'Error' };
  const retry = (required: boolean) => ({ 'Retry-After': { required, schema: { type: 'integer' } } });
  const added = (status: string, classification: string) => [{ kind: 'response-added', status, classification }];
  const removed = (status: string, classification: string) => [{ kind: 'response-removed', status, classification }];
  const classes = [
    ['404', '400'],
    ['503', '500'],
    ['4XX', '400'],
    ['5XX', '500'],
  ];

  it.each(['404', '503', '4XX', '5XX'])('reads a new %s as additive when the old document lists no error', (status) => {
    for (const response of [problem, other, bare]) {
      const next = { ...ok, [status]: response };
      expect(responseChanges({}, ok, {}, next, 'response')).toEqual(added(status, 'additive'));
      expect(responseChanges({}, next, {}, ok, 'response')).toEqual(removed(status, 'additive'));
    }
  });

  it('does not use the x00 response of another class', () => {
    const base = { ...ok, 400: problem };
    for (const response of [problem, other, bare]) {
      expect(responseChanges({}, base, {}, { ...base, 503: response }, 'response')).toEqual(added('503', 'additive'));
      expect(responseChanges({}, { ...base, 503: response }, {}, base, 'response')).toEqual(removed('503', 'additive'));
    }
  });

  it.each(classes)('compares a new %s with the %s that the old document lists', (status, x00) => {
    const base = { ...ok, [x00]: problem };
    expect(responseChanges({}, base, {}, { ...base, [status]: problem }, 'response')).toEqual(
      added(status, 'additive'),
    );
    expect(responseChanges({}, base, {}, { ...base, [status]: other }, 'response')).toEqual(added(status, 'breaking'));
    // The handler expects a body, and a handler without a body does not read one.
    expect(responseChanges({}, base, {}, { ...base, [status]: bare }, 'response')).toEqual(added(status, 'breaking'));
    const empty = { ...ok, [x00]: bare };
    expect(responseChanges({}, empty, {}, { ...empty, [status]: problem }, 'response')).toEqual(
      added(status, 'breaking'),
    );
    expect(responseChanges({}, empty, {}, { ...empty, [status]: bare }, 'response')).toEqual(added(status, 'additive'));
    // The removal does not look at the x00 response.
    for (const response of [problem, other, bare]) {
      expect(responseChanges({}, { ...base, [status]: response }, {}, base, 'response')).toEqual(
        removed(status, 'additive'),
      );
    }
  });

  it.each(classes)('compares the headers of a new %s with those of the listed %s', (status, x00) => {
    const optional = { ...ok, [x00]: json(message('string'), retry(false)) };
    const required = { ...ok, [x00]: json(message('string'), retry(true)) };
    const plain = { ...ok, [x00]: problem };
    const next = (base: object, headers?: object) => ({ ...base, [status]: json(message('string'), headers) });
    expect(responseChanges({}, optional, {}, next(optional), 'response')).toEqual(added(status, 'breaking'));
    expect(responseChanges({}, required, {}, next(required, retry(false)), 'response')).toEqual(
      added(status, 'breaking'),
    );
    expect(
      responseChanges({}, required, {}, next(required, { 'retry-after': retry(true)['Retry-After'] }), 'response'),
    ).toEqual(added(status, 'additive'));
    expect(responseChanges({}, optional, {}, next(optional, retry(true)), 'response')).toEqual(
      added(status, 'additive'),
    );
    expect(responseChanges({}, plain, {}, next(plain, retry(true)), 'response')).toEqual(added(status, 'additive'));
  });

  it.each(['400', '500'])('reads a new %s beside another code of its class as additive', (x00) => {
    const sibling = x00[0] + '09';
    const base = { ...ok, [sibling]: problem };
    expect(responseChanges({}, base, {}, { ...base, [x00]: other }, 'response')).toEqual(added(x00, 'additive'));
    expect(responseChanges({}, { ...base, [x00]: other }, {}, base, 'response')).toEqual(removed(x00, 'additive'));
  });

  it.each(['5XX', '5xx', 'default'])('prefers the %s of the old document to its 500', (fallback) => {
    const same = { ...ok, 500: other, [fallback]: problem };
    expect(responseChanges({}, same, {}, { ...same, 503: problem }, 'response')).toEqual([]);
    const different = { ...ok, 500: problem, [fallback]: other };
    expect(responseChanges({}, different, {}, { ...different, 503: problem }, 'response')).toEqual([
      { kind: 'response-body-changed', status: '503', classification: 'breaking' },
    ]);
  });

  it('compares a moved error with the old x00 response', () => {
    const before = { ...ok, 500: problem };
    expect(responseChanges({}, before, {}, { ...ok, 503: problem }, 'response')).toEqual([
      ...removed('500', 'additive'),
      ...added('503', 'additive'),
    ]);
    expect(responseChanges({}, before, {}, { ...ok, 503: other }, 'response')).toEqual([
      ...removed('500', 'additive'),
      ...added('503', 'breaking'),
    ]);
    expect(responseChanges({}, before, {}, { ...ok, '5XX': other }, 'response')).toEqual([
      { kind: 'response-body-changed', status: '500', classification: 'breaking' },
      ...added('5XX', 'breaking'),
    ]);
  });

  it('follows a reference to the x00 response and to the new response', () => {
    const doc = (schema: unknown) => ({ components: { responses: { Problem: json(schema) } } });
    const ref = { $ref: '#/components/responses/Problem' };
    const base = { ...ok, 500: ref };
    expect(
      responseChanges(doc(message('string')), base, doc(message('string')), { ...base, 503: ref }, 'response'),
    ).toEqual(added('503', 'additive'));
    expect(
      responseChanges(doc(message('string')), base, doc(message('integer')), { ...base, 503: ref }, 'response'),
    ).toEqual([
      { kind: 'response-body-changed', status: '500', classification: 'breaking' },
      ...added('503', 'breaking'),
    ]);
  });

  it.each(['100', '201', '302', '1XX', '2XX', '3XX', 'default'])('keeps a new %s response breaking', (status) => {
    for (const base of [ok, { ...ok, 400: problem, 500: problem }]) {
      expect(responseChanges({}, base, {}, { ...base, [status]: ok[200] }, 'response')).toEqual(
        added(status, 'breaking'),
      );
      expect(responseChanges({}, base, {}, { ...base, [status]: problem }, 'response')).toEqual(
        added(status, 'breaking'),
      );
    }
  });

  it('keeps a changed body or header of a listed error breaking', () => {
    const base = { ...ok, 400: json(message('string'), retry(false)) };
    expect(responseChanges({}, base, {}, { ...ok, 400: json(message('integer'), retry(false)) }, 'response')).toEqual([
      { kind: 'response-body-changed', status: '400', classification: 'breaking' },
    ]);
    expect(responseChanges({}, base, {}, { ...ok, 400: problem }, 'response')).toEqual([
      { kind: 'response-header-changed', status: '400', header: 'retry-after', classification: 'breaking' },
    ]);
  });

  it.each(classes)('keeps the acknowledgement rule for a new %s beside a %s', (status, x00) => {
    // The client sends the acknowledgement of a webhook or a callback.
    const base = { ...ok, [x00]: problem };
    for (const response of [problem, other, bare]) {
      const next = { ...base, [status]: response };
      expect(responseChanges({}, base, {}, next, 'request')).toEqual(added(status, 'additive'));
      expect(responseChanges({}, next, {}, base, 'request')).toEqual(removed(status, 'breaking'));
    }
  });
});
