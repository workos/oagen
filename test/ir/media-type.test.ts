import { describe, it, expect } from 'vitest';
import {
  BINARY_RESPONSE_MEDIA_TYPES,
  isBytesOnlyMediaType,
  isFormMediaType,
  isJsonMediaType,
  isPlainJsonMediaType,
  isRawBytesMediaType,
  isXmlMediaType,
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

describe('isXmlMediaType', () => {
  it('reads `application/xml`, `text/xml` and the `+xml` suffix, by essence', () => {
    const xml = ['application/xml', 'text/xml', 'image/svg+xml', 'Application/Atom+XML; charset=utf-8'];
    expect(xml.filter(isXmlMediaType)).toEqual(xml);
    const other = ['application/json', 'text/plain', 'application/xml-dtd', 'application/*', 'application/zip'];
    expect(other.filter(isXmlMediaType)).toEqual([]);
    // The spreadsheet format of Office Open XML is a ZIP archive.
    expect(isXmlMediaType('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')).toBe(false);
  });
});

describe('isFormMediaType', () => {
  it('reads `application/x-www-form-urlencoded` and each `multipart/*` type, by essence', () => {
    const forms = [
      'application/x-www-form-urlencoded',
      'Application/X-WWW-Form-Urlencoded; charset=utf-8',
      'multipart/form-data',
      'multipart/form-data; boundary=x',
      'multipart/mixed',
      'multipart/*',
    ];
    expect(forms.filter(isFormMediaType)).toEqual(forms);
    expect(['application/json', 'text/plain', 'application/octet-stream', '*/*'].filter(isFormMediaType)).toEqual([]);
  });
});

/**
 * The one rule for raw bytes on the wire (#1063): each concrete media type
 * that is not structured. `test/differ/binary-response.test.ts` pins what
 * `oagen diff` does with the answer.
 */
describe('isRawBytesMediaType', () => {
  it('is true for a concrete media type that is not structured', () => {
    const raw = [
      'application/octet-stream',
      'application/pdf',
      'application/zip',
      'application/gzip',
      'audio/mpeg',
      'video/mp4',
      'image/png',
      'image/jpeg',
      'image/gif',
      'image/webp',
      'image/avif',
      'image/tiff',
      'font/woff2',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/cbor',
      'application/x-protobuf',
    ];
    expect(raw.filter((mediaType) => !isRawBytesMediaType(mediaType))).toEqual([]);
  });

  it('is false for JSON and XML, with their suffixes', () => {
    const structured = [
      'application/json',
      'application/vnd.api+json',
      'application/problem+json',
      'application/xml',
      'text/xml',
      'image/svg+xml',
      'application/atom+xml',
    ];
    expect(structured.filter(isRawBytesMediaType)).toEqual([]);
  });

  it('is false for YAML and for a JSON sequence, which a client parses into values', () => {
    const parsed = [
      'application/yaml',
      'application/x-yaml',
      'application/vnd.oai.openapi+yaml',
      'application/x-ndjson',
      'application/jsonl',
      'application/json-seq',
      'application/geo+json-seq',
    ];
    expect(parsed.filter(isRawBytesMediaType)).toEqual([]);
  });

  it('is false for each `text/*` type, for a form and for each `multipart/*` type', () => {
    const structured = [
      'text/plain',
      'text/html',
      'text/csv',
      'text/event-stream',
      'application/x-www-form-urlencoded',
      'multipart/form-data',
      'multipart/mixed',
      'multipart/byteranges',
    ];
    expect(structured.filter(isRawBytesMediaType)).toEqual([]);
  });

  it('is false for a media range, which also includes structured types', () => {
    const ranges = ['*/*', 'image/*', 'application/*', 'audio/*', 'application/*+json', 'application/vnd.*'];
    expect(ranges.filter(isRawBytesMediaType)).toEqual([]);
  });

  it('is false for a key that is not `type/subtype`', () => {
    const keys = ['', 'zip', 'application/', '/zip', 'application/zip/extra', 'application/zip, application/gzip'];
    expect(keys.filter(isRawBytesMediaType)).toEqual([]);
  });

  it('compares the media type by essence, so parameters and letter case do not change the answer', () => {
    expect(isRawBytesMediaType('Application/Zip; x=1')).toBe(true);
    expect(isRawBytesMediaType(' application/zip ; charset=utf-8')).toBe(true);
    expect(isRawBytesMediaType('IMAGE/PNG')).toBe(true);
    expect(isRawBytesMediaType('Image/SVG+XML; charset=utf-8')).toBe(false);
    expect(isRawBytesMediaType('TEXT/PLAIN; charset=utf-8')).toBe(false);
    expect(isRawBytesMediaType('Application/JSON; charset=utf-8')).toBe(false);
    expect(isRawBytesMediaType('Image/*; q=0.8')).toBe(false);
  });

  it('agrees with the media types that the parser reads in a fixed way', () => {
    // A response body that the SDK types as a binary string is raw bytes.
    expect(BINARY_RESPONSE_MEDIA_TYPES.filter((mediaType) => !isRawBytesMediaType(mediaType))).toEqual([]);
    // A request body is raw bytes exactly when the pick gives it the `binary` encoding.
    const picked = [
      'application/json',
      'application/merge-patch+json',
      'multipart/form-data',
      'application/x-www-form-urlencoded',
      'application/octet-stream',
      'text/plain',
    ];
    for (const mediaType of picked) {
      expect([mediaType, isRawBytesMediaType(mediaType)]).toEqual([
        mediaType,
        requestBodyEncodingOf(mediaType) === 'binary',
      ]);
    }
  });
});

describe('isRawBytesMediaType with a parsed syntax that has no `+json` suffix (#1077)', () => {
  it('is false for a subtype with the token `json` or `yaml`', () => {
    const parsed = [
      'application/x-amz-json-1.0',
      'application/x-amz-json-1.1',
      'Application/X-Amz-Json-1.1; charset=utf-8',
      'application/x-json',
      'application/json-patch',
      'application/vnd.yaml',
      'application/x-yaml',
      'application/yaml',
    ];
    expect(parsed.filter(isRawBytesMediaType)).toEqual([]);
  });

  it('is false for the JSON line formats, JSON5 and a CSP report', () => {
    const parsed = [
      'application/jsonl',
      'application/jsonlines',
      'application/x-jsonlines',
      'application/ndjson',
      'application/x-ndjson',
      'application/x-ldjson',
      'application/json5',
      'application/csp-report',
      'APPLICATION/CSP-REPORT; charset=utf-8',
    ];
    expect(parsed.filter(isRawBytesMediaType)).toEqual([]);
  });

  it('reads a token, not a part of a word', () => {
    // No token of these subtypes is `json`, `xml` or `yaml`.
    const raw = ['application/jsonp', 'application/ubjson', 'application/bson', 'application/vnd.wap.wbxml'];
    expect(raw.filter((mediaType) => !isRawBytesMediaType(mediaType))).toEqual([]);
  });

  it('does not change what the parser reads as JSON', () => {
    const notJsonForTheParser = ['application/x-amz-json-1.1', 'application/x-json', 'application/ndjson'];
    expect(notJsonForTheParser.filter(isJsonMediaType)).toEqual([]);
    expect(notJsonForTheParser.map(requestBodyEncodingOf)).toEqual([undefined, undefined, undefined]);
  });
});

/**
 * A raw bytes media type that can name only bytes (#1077). Under another
 * raw bytes media type, `oagen diff` lets the document say that the body is
 * a parsed value (`test/differ/binary-response.test.ts`).
 */
describe('isBytesOnlyMediaType', () => {
  it('is true for the binary list of the parser and for each image type that is raw bytes', () => {
    const bytes = [
      ...BINARY_RESPONSE_MEDIA_TYPES,
      'image/png',
      'image/jpeg',
      'image/gif',
      'image/webp',
      'image/avif',
      'image/tiff',
      'Image/PNG; q=0.8',
      'Application/PDF; version=1.7',
    ];
    expect(bytes.filter((mediaType) => !isBytesOnlyMediaType(mediaType))).toEqual([]);
  });

  it('is false for a raw bytes media type that can name a parsed format', () => {
    const open = [
      'application/zip',
      'application/gzip',
      'application/cbor',
      'application/msgpack',
      'application/x-protobuf',
      'audio/mpeg',
      'video/mp4',
      'font/woff2',
    ];
    expect(open.filter(isBytesOnlyMediaType)).toEqual([]);
    expect(open.filter((mediaType) => !isRawBytesMediaType(mediaType))).toEqual([]);
  });

  it('is false for a media type that is not raw bytes', () => {
    const other = ['image/svg+xml', 'image/*', '*/*', 'application/json', 'text/plain', 'multipart/form-data', 'png'];
    expect(other.filter(isBytesOnlyMediaType)).toEqual([]);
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
