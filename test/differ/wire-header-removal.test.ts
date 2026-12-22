import { expect, it } from 'vitest';
import { responseChanges } from '../../src/differ/wire-responses.js';

it.each([true, false])('distinguishes reply and response header removal (required %s)', (required) => {
  const before = { 200: { headers: { 'X-Receipt-Id': { required, schema: { type: 'string' } } } } };
  const after = { 200: {} };
  const change = { kind: 'response-header-changed', status: '200', header: 'x-receipt-id' };
  expect(responseChanges({}, before, {}, after, 'request')).toEqual([{ ...change, classification: 'additive' }]);
  expect(responseChanges({}, before, {}, after, 'response')).toEqual([{ ...change, classification: 'breaking' }]);
});
