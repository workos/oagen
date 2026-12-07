import { describe, it, expect } from 'vitest';
import {
  isJsonMediaType,
  isPlainJsonMediaType,
  mediaTypeEssence,
  parseMediaType,
  pickRequestBodyMediaType,
  requestBodyEncodingOf,
} from '../../src/ir/media-type.js';
import * as utils from '../../src/utils/media-type.js';

/**
 * The pick of the media type that a request body is read from is in layer 0
 * (#810): the parser asks it for the `content` map of a document, and the
 * public-client surface asks it for the media types that stay. The parser's
 * own tests (`test/parser/request-body-media-types.test.ts`) pin what a
 * document gives; these pin the rule itself.
 */

/** An entry of a body: its media type, and if it declares a schema. */
type Entry = [mediaType: string, hasSchema: boolean];

const pick = (entries: Entry[]): string | undefined => {
  const picked = pickRequestBodyMediaType(
    entries,
    ([mediaType]) => mediaType,
    ([, hasSchema]) => hasSchema,
  );
  return picked && `${picked.entry[0]} -> ${picked.essence} (${picked.encoding})`;
};

describe('pickRequestBodyMediaType', () => {
  const all: Entry[] = [
    ['text/plain', true],
    ['application/octet-stream', true],
    ['application/x-www-form-urlencoded', true],
    ['multipart/form-data', true],
    ['application/vnd.api+json', true],
    ['application/json', true],
  ];

  it('tries the tiers in one order, whatever the order of the document', () => {
    const order: string[] = [];
    let rest = all;
    while (rest.length > 0) {
      const picked = pickRequestBodyMediaType(
        rest,
        ([mediaType]) => mediaType,
        ([, hasSchema]) => hasSchema,
      );
      order.push(`${picked?.essence} (${picked?.encoding})`);
      rest = rest.filter((entry) => entry !== picked?.entry);
    }
    expect(order).toEqual([
      'application/json (json)',
      'application/vnd.api+json (json)',
      'multipart/form-data (form-data)',
      'application/x-www-form-urlencoded (form-urlencoded)',
      'application/octet-stream (binary)',
      'text/plain (text)',
    ]);
    expect(pick([...all].reverse())).toBe('application/json -> application/json (json)');
  });

  it('takes the first entry of a tier in document order, and returns that entry itself', () => {
    const first: Entry = ['application/merge-patch+json', true];
    const second: Entry = ['application/vnd.api+json', true];
    expect(
      pickRequestBodyMediaType(
        [first, second],
        ([t]) => t,
        ([, s]) => s,
      )?.entry,
    ).toBe(first);
    expect(
      pickRequestBodyMediaType(
        [second, first],
        ([t]) => t,
        ([, s]) => s,
      )?.entry,
    ).toBe(second);
  });

  it('reads a JSON entry or a form entry only when it declares a schema', () => {
    expect(
      pick([
        ['application/json', false],
        ['application/vnd.api+json', false],
        ['multipart/form-data', false],
        ['application/x-www-form-urlencoded', true],
      ]),
    ).toBe('application/x-www-form-urlencoded -> application/x-www-form-urlencoded (form-urlencoded)');
    expect(
      pick([
        ['application/json', false],
        ['application/x-www-form-urlencoded', false],
      ]),
    ).toBeUndefined();
  });

  it('reads a binary entry or a text entry with or without a schema', () => {
    expect(pick([['application/octet-stream', false]])).toBe(
      'application/octet-stream -> application/octet-stream (binary)',
    );
    expect(
      pick([
        ['text/plain', false],
        ['application/json', false],
      ]),
    ).toBe('text/plain -> text/plain (text)');
  });

  it('compares a media type by its essence, and gives the essence back', () => {
    expect(
      pick([
        ['Application/X-WWW-Form-Urlencoded; charset=utf-8', true],
        ['APPLICATION/JSON ; charset=utf-8', true],
      ]),
    ).toBe('APPLICATION/JSON ; charset=utf-8 -> application/json (json)');
    expect(pick([['multipart/form-data; boundary=x', true]])).toBe(
      'multipart/form-data; boundary=x -> multipart/form-data (form-data)',
    );
  });

  it('reads no media range and no other media type', () => {
    expect(
      pick([
        ['application/*', true],
        ['application/*+json', true],
        ['*/*', true],
        ['application/xml', true],
        ['text/csv', true],
      ]),
    ).toBeUndefined();
    expect(pick([])).toBeUndefined();
  });
});

describe('requestBodyEncodingOf', () => {
  it('gives the encoding of the tier that reads the media type', () => {
    expect(
      [
        'application/json; charset=utf-8',
        'application/merge-patch+json',
        'multipart/form-data',
        'application/x-www-form-urlencoded',
        'application/octet-stream',
        'text/plain',
        'application/xml',
        'application/*+json',
      ].map(requestBodyEncodingOf),
    ).toEqual(['json', 'json', 'form-data', 'form-urlencoded', 'binary', 'text', undefined, undefined]);
  });
});

describe('the readers of a media type that `src/utils/media-type.ts` exports', () => {
  it('are the ones of `src/ir/media-type.ts`', () => {
    expect(utils.parseMediaType).toBe(parseMediaType);
    expect(utils.mediaTypeEssence).toBe(mediaTypeEssence);
    expect(utils.isJsonMediaType).toBe(isJsonMediaType);
    expect(utils.isPlainJsonMediaType).toBe(isPlainJsonMediaType);
  });
});
