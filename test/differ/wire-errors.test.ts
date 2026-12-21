import { describe, it, expect } from 'vitest';
import { responseChanges } from '../../src/differ/wire-responses.js';

const ok = { 200: { description: 'OK' } };
const error = { description: 'Denied', content: { 'application/json': { schema: { type: 'string' } } } };

describe('error statuses on the wire (#939)', () => {
  it.each(['403', '500', '4XX', '5XX'])('separates withdrawing and introducing a %s', (status) => {
    const responses = { ...ok, [status]: error };
    expect(responseChanges({}, responses, {}, ok, 'response')).toEqual([
      { kind: 'response-removed', status, classification: 'additive' },
    ]);
    expect(responseChanges({}, ok, {}, responses, 'response')).toEqual([
      { kind: 'response-added', status, classification: 'breaking' },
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
