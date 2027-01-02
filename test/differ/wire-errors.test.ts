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

  it.each(['201', '3XX'])('keeps removal of a %s response breaking', (status) => {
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

describe('a new error status on the wire (#968)', () => {
  it.each(['404', '503', '4XX', '5XX'])('reads a new %s as additive when the old document lists no error', (status) => {
    for (const response of [problem, other, bare]) {
      const next = { ...ok, [status]: response };
      expect(responseChanges({}, ok, {}, next, 'response')).toEqual(added(status, 'additive'));
      expect(responseChanges({}, next, {}, ok, 'response')).toEqual(removed(status, 'additive'));
    }
  });

  it('reads a new 503 beside a listed 400 as additive', () => {
    const base = { ...ok, 400: problem };
    for (const response of [problem, other, bare]) {
      expect(responseChanges({}, base, {}, { ...base, 503: response }, 'response')).toEqual(added('503', 'additive'));
      expect(responseChanges({}, { ...base, 503: response }, {}, base, 'response')).toEqual(removed('503', 'additive'));
    }
  });

  // The x00 response of the class is not a cover. Only an exact status, a
  // range or `default` says what the body of a status is.
  it.each(classes)('does not compare a new %s with the listed %s', (status, x00) => {
    const base = { ...ok, [x00]: problem };
    for (const response of [problem, other, bare]) {
      expect(responseChanges({}, base, {}, { ...base, [status]: response }, 'response')).toEqual(
        added(status, 'additive'),
      );
      expect(responseChanges({}, { ...base, [status]: response }, {}, base, 'response')).toEqual(
        removed(status, 'additive'),
      );
    }
    const empty = { ...ok, [x00]: bare };
    for (const response of [problem, bare]) {
      expect(responseChanges({}, empty, {}, { ...empty, [status]: response }, 'response')).toEqual(
        added(status, 'additive'),
      );
    }
  });

  it.each(classes)('does not compare the headers of a new %s with those of the listed %s', (status, x00) => {
    const optional = { ...ok, [x00]: json(message('string'), retry(false)) };
    const required = { ...ok, [x00]: json(message('string'), retry(true)) };
    const plain = { ...ok, [x00]: problem };
    const next = (base: object, headers?: object) => ({ ...base, [status]: json(message('string'), headers) });
    for (const [base, after] of [
      [optional, next(optional)],
      [required, next(required)],
      [required, next(required, retry(false))],
      [optional, next(optional, retry(true))],
      [plain, next(plain, retry(true))],
    ]) {
      expect(responseChanges({}, base, {}, after, 'response')).toEqual(added(status, 'additive'));
    }
  });

  it.each(['400', '500'])('reads a new %s beside another code of its class as additive', (x00) => {
    const sibling = x00[0] + '09';
    const base = { ...ok, [sibling]: problem };
    expect(responseChanges({}, base, {}, { ...base, [x00]: other }, 'response')).toEqual(added(x00, 'additive'));
    expect(responseChanges({}, { ...base, [x00]: other }, {}, base, 'response')).toEqual(removed(x00, 'additive'));
  });

  it.each(['5XX', '5xx', 'default'])('compares a new 503 with the %s of the old document', (fallback) => {
    const same = { ...ok, 500: other, [fallback]: problem };
    expect(responseChanges({}, same, {}, { ...same, 503: problem }, 'response')).toEqual([]);
    const different = { ...ok, 500: problem, [fallback]: other };
    expect(responseChanges({}, different, {}, { ...different, 503: problem }, 'response')).toEqual([
      { kind: 'response-body-changed', status: '503', classification: 'breaking' },
    ]);
    const header = { ...ok, [fallback]: json(message('string'), retry(false)) };
    expect(responseChanges({}, header, {}, { ...header, 503: problem }, 'response')).toEqual([
      { kind: 'response-header-changed', status: '503', header: 'retry-after', classification: 'breaking' },
    ]);
  });

  it('reads a moved error as a removal and an addition', () => {
    const before = { ...ok, 500: problem };
    for (const response of [problem, other, bare]) {
      expect(responseChanges({}, before, {}, { ...ok, 503: response }, 'response')).toEqual([
        ...removed('500', 'additive'),
        ...added('503', 'additive'),
      ]);
    }
    // The new range covers the listed 500, so the 500 has an effective response.
    expect(responseChanges({}, before, {}, { ...ok, '5XX': other }, 'response')).toEqual([
      { kind: 'response-body-changed', status: '500', classification: 'breaking' },
      ...added('5XX', 'additive'),
    ]);
    expect(responseChanges({}, before, {}, { ...ok, '5XX': problem }, 'response')).toEqual(added('5XX', 'additive'));
  });

  it('gives the same verdict for each key order', () => {
    expect(responseChanges({}, { 500: problem, ...ok }, {}, { 503: other, 500: problem, ...ok }, 'response')).toEqual(
      added('503', 'additive'),
    );
    expect(responseChanges({}, { ...ok, 500: problem }, {}, { ...ok, 500: problem, 503: other }, 'response')).toEqual(
      added('503', 'additive'),
    );
  });

  it('follows a reference to the new response', () => {
    const doc = (schema: unknown) => ({ components: { responses: { Problem: json(schema) } } });
    const ref = { $ref: '#/components/responses/Problem' };
    const base = { ...ok, 500: ref };
    const text = doc(message('string'));
    const number = doc(message('integer'));
    expect(responseChanges(text, base, text, { ...base, 503: ref }, 'response')).toEqual(added('503', 'additive'));
    expect(responseChanges(text, base, number, { ...base, 503: ref }, 'response')).toEqual([
      { kind: 'response-body-changed', status: '500', classification: 'breaking' },
      ...added('503', 'additive'),
    ]);
  });

  it.each(['100', '302', '1XX', '2XX', '3XX'])('keeps a new %s response breaking', (status) => {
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

  it.each(classes)('reads a new or removed %s acknowledgement beside a listed %s as additive', (status, x00) => {
    // The client sends the acknowledgement of a webhook or a callback.
    // The API reads a status that it does not list as the x00 of its class.
    const base = { ...ok, [x00]: problem };
    for (const response of [problem, other, bare]) {
      const next = { ...base, [status]: response };
      expect(responseChanges({}, base, {}, next, 'request')).toEqual(added(status, 'additive'));
      expect(responseChanges({}, next, {}, base, 'request')).toEqual(removed(status, 'additive'));
    }
  });
});

describe('a default response beside a listed 2xx on the wire (follow-up of #968)', () => {
  const pets = json({ type: 'array', items: { type: 'string' } });
  const body = (status: string) => [{ kind: 'response-body-changed', status, classification: 'breaking' }];

  it.each(['200', '201', '204', '2XX', '2xx'])(
    'reads a new or removed default beside a listed %s as additive',
    (status) => {
      const success = status === '204' ? bare : pets;
      for (const base of [
        { [status]: success },
        { [status]: success, 400: problem, 500: problem },
        { '1XX': bare, [status]: success, '3XX': bare },
      ]) {
        for (const response of [problem, other, bare, pets]) {
          const next = { ...base, default: response };
          expect(responseChanges({}, base, {}, next, 'response')).toEqual(added('default', 'additive'));
          expect(responseChanges({}, next, {}, base, 'response')).toEqual(removed('default', 'additive'));
        }
      }
    },
  );

  // #951 pinned this removal as breaking in "keeps removal of a %s response
  // breaking". #1084 pinned this addition in "keeps a new %s response breaking".
  it('reads the default of those tests as additive beside the listed 200', () => {
    expect(responseChanges({}, { ...ok, default: { description: 'Other' } }, {}, ok, 'response')).toEqual(
      removed('default', 'additive'),
    );
    for (const base of [ok, { ...ok, 400: problem, 500: problem }]) {
      expect(responseChanges({}, base, {}, { ...base, default: ok[200] }, 'response')).toEqual(
        added('default', 'additive'),
      );
      expect(responseChanges({}, base, {}, { ...base, default: problem }, 'response')).toEqual(
        added('default', 'additive'),
      );
    }
  });

  it('gives a default the verdict of the 4XX and 5XX ranges beside 1XX, 2XX and 3XX', () => {
    const base = { '1XX': bare, '2XX': pets, '3XX': bare };
    const ranges = { ...base, '4XX': problem, '5XX': problem };
    const fallback = { ...base, default: problem };
    expect(responseChanges({}, base, {}, ranges, 'response')).toEqual([
      ...added('4XX', 'additive'),
      ...added('5XX', 'additive'),
    ]);
    expect(responseChanges({}, base, {}, fallback, 'response')).toEqual(added('default', 'additive'));
    expect(responseChanges({}, ranges, {}, base, 'response')).toEqual([
      ...removed('4XX', 'additive'),
      ...removed('5XX', 'additive'),
    ]);
    expect(responseChanges({}, fallback, {}, base, 'response')).toEqual(removed('default', 'additive'));
    // The two documents give each status the same response.
    expect(responseChanges({}, ranges, {}, fallback, 'response')).toEqual(added('default', 'additive'));
    expect(responseChanges({}, fallback, {}, ranges, 'response')).toEqual(removed('default', 'additive'));
  });

  // Without a listed 2xx, the default can be the success response.
  it.each([
    ['no response', {}],
    ['a 302', { 302: bare }],
    ['a 3XX', { '3XX': bare }],
    ['a 400', { 400: problem }],
    ['each range but 2XX', { '1XX': bare, '3XX': bare, '4XX': problem, '5XX': problem }],
    ['a 20X key', { '20X': pets, 400: problem }],
    ['an x-200 key', { 'x-200': pets, 400: problem }],
  ])('keeps a new or removed default breaking beside %s', (_, base) => {
    for (const response of [pets, problem, bare]) {
      const next = { ...base, default: response };
      expect(responseChanges({}, base, {}, next, 'response')).toEqual(added('default', 'breaking'));
      expect(responseChanges({}, next, {}, base, 'response')).toEqual(removed('default', 'breaking'));
    }
  });

  it('keeps a default breaking when only the new document lists a 2xx', () => {
    const before = { 400: problem };
    const after = { 200: pets, 400: problem, default: problem };
    expect(responseChanges({}, before, {}, after, 'response')).toEqual([
      ...added('200', 'breaking'),
      ...added('default', 'breaking'),
    ]);
    expect(responseChanges({}, after, {}, before, 'response')).toEqual([
      ...removed('200', 'breaking'),
      ...removed('default', 'breaking'),
    ]);
  });

  it('keeps a default breaking when only the old document lists a 2xx', () => {
    // The new default covers the 200 of the old document.
    const before = { 200: pets, 400: problem };
    const same = { 400: problem, default: pets };
    expect(responseChanges({}, before, {}, same, 'response')).toEqual(added('default', 'breaking'));
    expect(responseChanges({}, same, {}, before, 'response')).toEqual(removed('default', 'breaking'));
    expect(responseChanges({}, { 200: pets }, {}, { default: problem }, 'response')).toEqual([
      ...body('200'),
      ...added('default', 'breaking'),
    ]);
    expect(responseChanges({}, { default: problem }, {}, { 200: pets }, 'response')).toEqual([
      ...removed('default', 'breaking'),
      ...body('200'),
    ]);
  });

  it('keeps the comparison of a listed status that the new default covers', () => {
    const covered = (status: string, listed: object, fallback: object) =>
      responseChanges({}, { 200: pets, [status]: listed }, {}, { 200: pets, default: fallback }, 'response');
    expect(covered('400', problem, problem)).toEqual(added('default', 'additive'));
    expect(covered('400', problem, other)).toEqual([...body('400'), ...added('default', 'additive')]);
    expect(covered('400', problem, bare)).toEqual([...body('400'), ...added('default', 'additive')]);
    expect(covered('4XX', problem, other)).toEqual([...body('4XX'), ...added('default', 'additive')]);
    expect(covered('201', pets, problem)).toEqual([...body('201'), ...added('default', 'additive')]);
    expect(covered('302', json(message('string'), retry(false)), problem)).toEqual([
      { kind: 'response-header-changed', status: '302', header: 'retry-after', classification: 'breaking' },
      ...added('default', 'additive'),
    ]);
  });

  it('keeps a changed body or header of a listed default breaking', () => {
    const base = { 200: pets, default: json(message('string'), retry(false)) };
    expect(
      responseChanges({}, base, {}, { 200: pets, default: json(message('integer'), retry(false)) }, 'response'),
    ).toEqual(body('default'));
    expect(responseChanges({}, base, {}, { 200: pets, default: problem }, 'response')).toEqual([
      { kind: 'response-header-changed', status: 'default', header: 'retry-after', classification: 'breaking' },
    ]);
  });

  it.each(['100', '201', '302', '1XX', '2XX', '3XX'])('keeps a new %s breaking beside a new default', (status) => {
    const base = { 200: pets };
    expect(responseChanges({}, base, {}, { ...base, [status]: bare, default: problem }, 'response')).toEqual([
      ...added(status, 'breaking'),
      ...added('default', 'additive'),
    ]);
  });

  it('gives the same verdict for each key order', () => {
    const base = { '2XX': pets };
    expect(responseChanges({}, base, {}, { default: problem, '2XX': pets }, 'response')).toEqual(
      added('default', 'additive'),
    );
    expect(responseChanges({}, base, {}, { '2XX': pets, default: problem }, 'response')).toEqual(
      added('default', 'additive'),
    );
    expect(responseChanges({}, { default: problem, '3XX': bare }, {}, { '3XX': bare }, 'response')).toEqual(
      removed('default', 'breaking'),
    );
  });

  it('follows a reference to the default response and to the listed 2xx', () => {
    const doc = { components: { responses: { Problem: problem, Pets: pets } } };
    const ref = (name: string) => ({ $ref: '#/components/responses/' + name });
    const base = { 200: ref('Pets') };
    expect(responseChanges(doc, base, doc, { ...base, default: ref('Problem') }, 'response')).toEqual(
      added('default', 'additive'),
    );
    const errors = { 400: ref('Problem') };
    expect(responseChanges(doc, errors, doc, { ...errors, default: ref('Pets') }, 'response')).toEqual(
      added('default', 'breaking'),
    );
  });

  it('keeps the rule of a default acknowledgement', () => {
    // The default of an acknowledgement also accepts a 1xx, 2xx or 3xx reply.
    for (const base of [ok, { ...ok, 400: bare, 500: bare }]) {
      for (const response of [bare, problem]) {
        const next = { ...base, default: response };
        expect(responseChanges({}, base, {}, next, 'request')).toEqual(added('default', 'additive'));
        expect(responseChanges({}, next, {}, base, 'request')).toEqual(removed('default', 'breaking'));
      }
    }
  });
});

describe('a removed error acknowledgement on the wire (follow-up of #968)', () => {
  it.each([
    ['503', 'no 5xx', ok],
    ['503', 'a 502', { ...ok, 502: bare }],
    ['503', 'a 400', { ...ok, 400: bare }],
    ['503', 'an x-500 key', { ...ok, 'x-500': bare }],
    ['404', 'no 4xx', ok],
    ['404', 'a 500', { ...ok, 500: bare }],
    ['404', 'a 409', { ...ok, 409: bare }],
    ['5XX', 'no 500', ok],
    ['5XX', 'a 503', { ...ok, 503: bare }],
    ['4XX', 'a 500', { ...ok, 500: bare }],
  ])('keeps a removed %s acknowledgement breaking beside %s', (status, _, base) => {
    for (const response of [bare, problem]) {
      const next = { ...base, [status]: response };
      expect(responseChanges({}, base, {}, next, 'request')).toEqual(added(status, 'additive'));
      expect(responseChanges({}, next, {}, base, 'request')).toEqual(removed(status, 'breaking'));
    }
  });

  it.each(['400', '500'])('keeps a removed %s acknowledgement breaking', (x00) => {
    const sibling = x00[0] + '03';
    const opposite = x00 === '400' ? '500' : '400';
    for (const base of [ok, { ...ok, [sibling]: bare }, { ...ok, [opposite]: bare }]) {
      const next = { ...base, [x00]: bare };
      expect(responseChanges({}, base, {}, next, 'request')).toEqual(added(x00, 'additive'));
      expect(responseChanges({}, next, {}, base, 'request')).toEqual(removed(x00, 'breaking'));
    }
  });

  it('reads an acknowledgement that moves to the x00 of its class as additive', () => {
    const before = { ...ok, 503: problem };
    const after = { ...ok, 500: problem };
    expect(responseChanges({}, before, {}, after, 'request')).toEqual([
      ...removed('503', 'additive'),
      ...added('500', 'additive'),
    ]);
    expect(responseChanges({}, after, {}, before, 'request')).toEqual([
      ...removed('500', 'breaking'),
      ...added('503', 'additive'),
    ]);
  });

  it('reads two removed acknowledgements beside the x00 as additive', () => {
    const base = { ...ok, 500: bare };
    expect(responseChanges({}, { ...base, 502: bare, 503: problem, '5xx': bare }, {}, base, 'request')).toEqual([
      ...removed('502', 'additive'),
      ...removed('503', 'additive'),
      ...removed('5XX', 'additive'),
    ]);
  });

  // The rule is for the 4xx and 5xx classes only.
  it.each([
    ['101', '100'],
    ['201', '200'],
    ['301', '300'],
    ['1XX', '100'],
    ['2XX', '200'],
    ['3XX', '300'],
  ])('keeps a removed %s acknowledgement breaking beside a listed %s', (status, x00) => {
    const base = { ...ok, [x00]: bare };
    const next = { ...base, [status]: bare };
    expect(responseChanges({}, base, {}, next, 'request')).toEqual(added(status, 'additive'));
    expect(responseChanges({}, next, {}, base, 'request')).toEqual(removed(status, 'breaking'));
  });

  it('does not compare a removed acknowledgement with the listed x00', () => {
    const strict = { ...ok, 500: json(message('string'), retry(true)) };
    for (const response of [problem, other, bare, json(message('string'), retry(false))]) {
      expect(responseChanges({}, { ...strict, 503: response }, {}, strict, 'request')).toEqual(
        removed('503', 'additive'),
      );
    }
  });

  // A range or a default of the new document covers the status. The
  // comparison of the effective responses comes before the x00 rule.
  it.each(['5XX', 'default'])('compares a removed 503 acknowledgement with a new %s', (fallback) => {
    const before = { ...ok, 500: bare, 503: problem };
    expect(responseChanges({}, before, {}, { ...ok, 500: bare, [fallback]: problem }, 'request')).toEqual(
      added(fallback, 'additive'),
    );
    expect(responseChanges({}, before, {}, { ...ok, 500: bare, [fallback]: other }, 'request')).toEqual([
      { kind: 'response-body-changed', status: '503', classification: 'breaking' },
      ...added(fallback, 'additive'),
    ]);
  });

  it('reads a listed x00 that is a reference', () => {
    const doc = { components: { responses: { Problem: problem } } };
    const ref = { $ref: '#/components/responses/Problem' };
    const base = { ...ok, 500: ref };
    expect(responseChanges(doc, { ...base, 503: ref }, doc, base, 'request')).toEqual(removed('503', 'additive'));
    expect(responseChanges(doc, { ...ok, 503: ref }, doc, ok, 'request')).toEqual(removed('503', 'breaking'));
  });

  it('keeps the rule of an operation response, which needs no x00', () => {
    for (const base of [ok, { ...ok, 500: bare }]) {
      expect(responseChanges({}, { ...base, 503: bare }, {}, base, 'response')).toEqual(removed('503', 'additive'));
    }
    expect(responseChanges({}, { ...ok, 500: bare }, {}, ok, 'response')).toEqual(removed('500', 'additive'));
  });
});

describe('a Responses Object with a value that is not a response (follow-up of #968)', () => {
  it.each([true, false, null, 0, 'text', [], {}, { $ref: '#/components/responses/Missing' }])(
    'gives a verdict for a listed x00 or 2xx with the value %j',
    (value) => {
      expect(
        responseChanges({}, { 200: value, 500: value, 503: bare }, {}, { 200: value, 500: value }, 'request'),
      ).toEqual(removed('503', 'additive'));
      expect(responseChanges({}, { 200: value }, {}, { 200: value, default: bare }, 'response')).toEqual(
        added('default', 'additive'),
      );
      for (const side of ['request', 'response'] as const) {
        expect(responseChanges({}, value, {}, { ...ok, default: bare, 503: bare }, side)).toHaveLength(3);
        expect(responseChanges({}, { ...ok, default: bare, 503: bare }, {}, value, side)).toHaveLength(3);
      }
    },
  );
});

describe('a new 201 beside a listed 200 on the wire (follow-up of #968)', () => {
  const list = { type: 'array', items: { type: 'string' } };
  const pet = { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } };
  const pets = json(list);
  const loose = json(pet);
  const strict = json({ ...pet, required: ['id'] });
  const body = (status: string, classification = 'breaking') => [
    { kind: 'response-body-changed', status, classification },
  ];

  // A client reads a 201 that it does not know as the 200 (RFC 9110 section
  // 15). The 201 is compatible when the client can read it as the 200 entry
  // of the old document.
  it('reads a new 201 with the response of the listed 200 as additive', () => {
    for (const listed of [pets, bare, json(list, retry(true)), json(list, retry(false))]) {
      for (const base of [{ 200: listed }, { 200: listed, 400: problem, 500: problem }]) {
        const next = { ...base, 201: listed };
        expect(responseChanges({}, base, {}, next, 'response')).toEqual(added('201', 'additive'));
        // A client can have a branch for the status, so its removal stays breaking.
        expect(responseChanges({}, next, {}, base, 'response')).toEqual(removed('201', 'breaking'));
      }
    }
  });

  // #1084 pinned the first half as breaking in "keeps a new %s response breaking".
  it('reads the new 201 of that test as additive when it is the entry of the 200', () => {
    for (const base of [ok, { ...ok, 400: problem, 500: problem }]) {
      expect(responseChanges({}, base, {}, { ...base, 201: ok[200] }, 'response')).toEqual(added('201', 'additive'));
      // The 200 has no body, so the client cannot read the body of the new status.
      expect(responseChanges({}, base, {}, { ...base, 201: problem }, 'response')).toEqual(added('201', 'breaking'));
    }
  });

  // Each other 2xx code has a meaning that a 200 does not have, and a 2XX
  // range covers those codes. A client that reads one as the 200 gets it wrong.
  const binary = {
    description: 'File',
    content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
  };
  const part = { ...binary, headers: { 'Content-Range': { required: true, schema: { type: 'string' } } } };
  it.each([
    ['202', 'the result is not ready', pets, pets],
    ['203', 'a proxy changed the body', pets, pets],
    ['204', 'no content, beside a 200 without a body', bare, bare],
    ['205', 'no content, beside a 200 without a body', bare, bare],
    ['206', 'a part of the body, with Content-Range', binary, part],
    ['206', 'a part of the body, with the entry of the 200', binary, binary],
    ['207', 'a body of parts', pets, pets],
    ['208', 'a repeated member', pets, pets],
    ['226', 'a delta of the body', pets, pets],
    ['299', 'a code that has no registration', pets, pets],
    ['2XX', 'each of those codes', pets, pets],
    ['2xx', 'each of those codes', pets, pets],
    ['2XX', 'each of those codes, with no body', bare, bare],
  ])('keeps a new %s breaking beside a compatible 200 (%s)', (key, _, listed, response) => {
    const status = key.toUpperCase();
    for (const base of [{ 200: listed }, { 200: listed, 400: problem, 500: problem }]) {
      const next = { ...base, [key]: response };
      expect(responseChanges({}, base, {}, next, 'response')).toEqual(added(status, 'breaking'));
      expect(responseChanges({}, next, {}, base, 'response')).toEqual(removed(status, 'breaking'));
    }
  });

  it('reads a new 201 with an additive difference from the 200 as additive', () => {
    // A narrower body, and a header that the 200 does not have.
    expect(responseChanges({}, { 200: loose }, {}, { 200: loose, 201: strict }, 'response')).toEqual(
      added('201', 'additive'),
    );
    expect(responseChanges({}, { 200: pets }, {}, { 200: pets, 201: json(list, retry(true)) }, 'response')).toEqual(
      added('201', 'additive'),
    );
    expect(responseChanges({}, { 200: binary }, {}, { 200: binary, 201: part }, 'response')).toEqual(
      added('201', 'additive'),
    );
  });

  it.each([
    ['another body', pets, loose],
    ['a wider body', strict, loose],
    ['no body', pets, bare],
    ['a body that the 200 does not have', bare, pets],
    ['another media type', pets, { description: 'Text', content: { 'text/plain': { schema: list } } }],
    ['no required header of the 200', json(list, retry(true)), pets],
    ['no optional header of the 200', json(list, retry(false)), pets],
    [
      'another type of a header of the 200',
      json(list, retry(true)),
      json(list, { 'Retry-After': { required: true, schema: { type: 'string' } } }),
    ],
  ])('keeps a new 201 breaking when it has %s', (_, listed, response) => {
    for (const status of ['201', '204', '2XX']) {
      const base = { 200: listed };
      const next = { ...base, [status]: response };
      expect(responseChanges({}, base, {}, next, 'response')).toEqual(added(status, 'breaking'));
      expect(responseChanges({}, next, {}, base, 'response')).toEqual(removed(status, 'breaking'));
    }
  });

  it('keeps a new 204 breaking beside a 200 with a body and beside a 200 without one', () => {
    expect(responseChanges({}, { 200: bare }, {}, { 200: bare, 204: bare }, 'response')).toEqual(
      added('204', 'breaking'),
    );
    expect(responseChanges({}, { 200: pets }, {}, { 200: pets, 204: bare }, 'response')).toEqual(
      added('204', 'breaking'),
    );
  });

  it.each([
    ['a 202', { 202: pets }, '201'],
    ['a 201', { 201: pets }, '200'],
    ['a 204', { 204: bare }, '201'],
    ['a 299', { 299: pets }, '201'],
    ['a 400', { 400: problem }, '201'],
    ['a 302', { 302: bare }, '201'],
    ['no response', {}, '201'],
    ['a 20X key', { '20X': pets }, '201'],
    ['an x-200 key', { 'x-200': pets }, '201'],
  ])('keeps a new 201 or 200 breaking when the old document lists %s and no 200 (%#)', (_, base, status) => {
    for (const response of [pets, bare]) {
      const next = { ...base, [status]: response };
      expect(responseChanges({}, base, {}, next, 'response')).toEqual(added(status, 'breaking'));
      expect(responseChanges({}, next, {}, base, 'response')).toEqual(removed(status, 'breaking'));
    }
  });

  it('keeps a new 201 breaking when only the new document lists the 200', () => {
    const before = { 400: problem };
    const after = { 200: pets, 201: pets, 400: problem };
    expect(responseChanges({}, before, {}, after, 'response')).toEqual([
      ...added('200', 'breaking'),
      ...added('201', 'breaking'),
    ]);
  });

  it('compares the new status with the 200 of the old document', () => {
    // The 200 becomes narrower in the same step. The 201 has the old body.
    expect(responseChanges({}, { 200: loose }, {}, { 200: strict, 201: loose }, 'response')).toEqual([
      ...body('200', 'additive'),
      ...added('201', 'additive'),
    ]);
    // The 200 becomes wider. A 201 with the new body is wider than the old 200.
    expect(responseChanges({}, { 200: strict }, {}, { 200: loose, 201: loose }, 'response')).toEqual([
      ...body('200'),
      ...added('201', 'breaking'),
    ]);
  });

  it('reads a status that moves from 200 to 201 as a breaking removal and an additive addition', () => {
    expect(responseChanges({}, { 200: pets }, {}, { 201: pets }, 'response')).toEqual([
      ...removed('200', 'breaking'),
      ...added('201', 'additive'),
    ]);
    expect(responseChanges({}, { 201: pets }, {}, { 200: pets }, 'response')).toEqual([
      ...removed('201', 'breaking'),
      ...added('200', 'breaking'),
    ]);
  });

  it('reads a new 201 beside a new 202, a new 2XX and a new default', () => {
    const base = { 200: pets };
    expect(responseChanges({}, base, {}, { ...base, 201: pets, 202: pets }, 'response')).toEqual([
      ...added('201', 'additive'),
      ...added('202', 'breaking'),
    ]);
    // The new 2XX range covers the 201 in the new document only. The 201 is still new.
    expect(responseChanges({}, base, {}, { '2XX': pets, default: problem, 200: pets, 201: pets }, 'response')).toEqual([
      ...added('201', 'additive'),
      ...added('2XX', 'breaking'),
      ...added('default', 'additive'),
    ]);
    expect(responseChanges({}, base, {}, { default: problem, '2XX': pets, 200: pets }, 'response')).toEqual([
      ...added('default', 'additive'),
      ...added('2XX', 'breaking'),
    ]);
  });

  // An exact status, then a range, then a default of the old document covers
  // the new status. That comparison comes before the rule for the 200.
  it.each(['2XX', 'default'])('compares a new 201 with the %s of the old document', (fallback) => {
    const base = { 200: loose, [fallback]: pets };
    expect(responseChanges({}, base, {}, { ...base, 201: pets }, 'response')).toEqual([]);
    expect(responseChanges({}, base, {}, { ...base, 201: loose }, 'response')).toEqual(body('201'));
  });

  it.each([
    ['101', '100'],
    ['301', '300'],
    ['1XX', '100'],
    ['3XX', '300'],
  ])('keeps a new %s breaking beside a listed %s', (status, x00) => {
    const base = { ...ok, [x00]: bare };
    const next = { ...base, [status]: bare };
    expect(responseChanges({}, base, {}, next, 'response')).toEqual(added(status, 'breaking'));
    expect(responseChanges({}, next, {}, base, 'response')).toEqual(removed(status, 'breaking'));
  });

  it('keeps the rule of a 2xx acknowledgement', () => {
    for (const status of ['201', '202', '2XX']) {
      for (const [listed, response] of [
        [pets, pets],
        [pets, loose],
        [bare, bare],
      ]) {
        const base = { 200: listed };
        const next = { ...base, [status]: response };
        expect(responseChanges({}, base, {}, next, 'request')).toEqual(added(status, 'additive'));
        expect(responseChanges({}, next, {}, base, 'request')).toEqual(removed(status, 'breaking'));
      }
    }
  });

  it('follows a reference to the 200, to the new response and to their schemas', () => {
    const doc = { components: { responses: { Pets: pets, Pet: loose }, schemas: { List: list } } };
    const ref = (name: string) => ({ $ref: '#/components/responses/' + name });
    const inline = json({ $ref: '#/components/schemas/List' });
    const base = { 200: ref('Pets') };
    expect(responseChanges(doc, base, doc, { ...base, 201: ref('Pets') }, 'response')).toEqual(
      added('201', 'additive'),
    );
    expect(responseChanges(doc, base, doc, { ...base, 201: inline }, 'response')).toEqual(added('201', 'additive'));
    expect(responseChanges(doc, base, doc, { ...base, 201: ref('Pet') }, 'response')).toEqual(added('201', 'breaking'));
    // The new document gives the component another body.
    const moved = { components: { responses: { Pets: loose } } };
    expect(responseChanges(doc, base, moved, { ...base, 201: ref('Pets') }, 'response')).toEqual([
      ...body('200'),
      ...added('201', 'breaking'),
    ]);
  });

  it.each([true, false, null, 0, 'text', [], {}, { $ref: '#/components/responses/Missing' }])(
    'gives a verdict for a listed 200 with the value %j',
    (value) => {
      expect(responseChanges({}, { 200: value }, {}, { 200: value, 201: value }, 'response')).toEqual(
        added('201', 'additive'),
      );
      expect(responseChanges({}, { 200: value }, {}, { 200: value, 201: pets }, 'response')).toEqual(
        added('201', 'breaking'),
      );
      for (const part of ['content', 'headers']) {
        const odd = { description: 'Odd', [part]: value };
        expect(responseChanges({}, { 200: odd }, {}, { 200: odd, 201: odd }, 'response')).toEqual(
          added('201', 'additive'),
        );
        expect(responseChanges({}, { 200: pets }, {}, { 200: pets, 201: odd }, 'response')).toHaveLength(1);
        expect(responseChanges({}, { 200: odd }, {}, { 200: odd, 201: pets }, 'response')).toHaveLength(1);
      }
    },
  );
});
