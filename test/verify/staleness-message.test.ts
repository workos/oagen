import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { registerExtractor } from '../../src/compat/extractor-registry.js';
import { nodeHints } from '../../src/compat/language-hints.js';
import type { ApiSurface } from '../../src/compat/types.js';
import { reachableSpecOf } from '../../src/engine/generate-files.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { ApiSpec } from '../../src/ir/types.js';
import { parseSpec } from '../../src/parser/parse.js';
import { compatScopeSpec } from '../../src/verify/run-compat-check.js';
import { runStalenessCheck } from '../../src/verify/run-staleness-check.js';

// Follow-up of #821. `runStalenessCheck` gets two scope specs. A scope spec
// can hold less than its document: the types that the SDK of the run holds.
// With the new document, the message of a stale symbol says if the symbol
// left the spec, or if the spec has it and the SDK of the run does not hold
// it. The rule holds for each run that writes less than the document: a
// public-client run, and a full run whose scope holds only the types that
// the engine writes.

const LANG = 'pets-g15-stale';
registerExtractor({
  language: LANG,
  hints: nodeHints,
  extract: async () => {
    throw new Error('not used');
  },
  extractSnapshot: async () => {
    throw new Error('not used');
  },
});

const GONE = 'is no longer defined in the OpenAPI spec';
const OFF_SURFACE = 'is in the OpenAPI spec, but it is not on the public-client surface';
const NO_READER = 'is in the OpenAPI spec, but no operation reads it';

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const list = (name: string) => ({ '200': { description: 'ok', ...json({ type: 'array', items: ref(name) }) } });
const str = { type: 'string' };
const object = (properties: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...more,
});
const constant = (openapi: string, value: string) =>
  openapi.startsWith('3.1') ? { type: 'string', const: value } : { type: 'string', enum: [value] };

type Doc = Record<string, unknown> & {
  paths: Record<string, Record<string, Record<string, unknown>>>;
  components: { schemas: Record<string, unknown> };
};

/**
 * `GET /pets` is public and returns `Pet`. `GET /admin/owners` returns
 * `Owner`, which reads the enum `OwnerKind`. `publicOwners` gives it the mark.
 */
const docOf = (openapi: string, publicOwners: boolean): Doc => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths: {
    '/pets': { get: { operationId: 'listPets', tags: ['Pets'], 'x-public-client': true, responses: list('Pet') } },
    '/admin/owners': {
      get: {
        operationId: 'listOwners',
        tags: ['Admin'],
        ...(publicOwners ? { 'x-public-client': true } : {}),
        responses: list('Owner'),
      },
    },
  },
  components: {
    schemas: {
      Pet: object({ id: str }),
      Owner: object({ id: str, kind: ref('OwnerKind') }),
      OwnerKind: { type: 'string', enum: ['person', 'company'] },
    },
  },
});

const iface = (name: string, ...fields: string[]) => ({
  name,
  fields: Object.fromEntries(fields.map((f) => [f, { name: f, type: 'string', optional: false }])),
  extends: [],
});
const cls = (name: string, ...methods: string[]) => ({
  name,
  methods: Object.fromEntries(methods.map((m) => [m, [{ name: m, params: [], returnType: 'void', async: true }]])),
  properties: {},
  constructorParams: [],
});
/** A baseline that holds each symbol of `docOf`, and `Orphan`, `OrphanKind` and `AuditEvent`. */
const baseline: ApiSurface = {
  language: LANG,
  extractedFrom: 'sdk',
  extractedAt: '2026-01-01T00:00:00Z',
  classes: {
    Pets: cls('Pets', 'list_pets'),
    Admin: cls('Admin', 'list_owners'),
    Orphans: cls('Orphans', 'list_orphans'),
  },
  interfaces: {
    Pet: iface('Pet', 'id'),
    Owner: iface('Owner', 'id', 'kind'),
    Orphan: iface('Orphan', 'id', 'kind'),
    AuditEvent: iface('AuditEvent', 'event'),
  },
  typeAliases: {},
  enums: {
    OwnerKind: { name: 'OwnerKind', members: { person: 'person', company: 'company' } },
    OrphanKind: { name: 'OrphanKind', members: { a: 'a', b: 'b' } },
  },
  exports: {},
};

describe('#G15 runStalenessCheck: the message says why a symbol is stale', () => {
  let tmp: string;
  let count = 0;

  beforeEach(() => {
    tmp = mkdtempSync(join(os.tmpdir(), 'oagen-staleness-message-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const parse = async (doc: unknown): Promise<ApiSpec> => {
    const file = join(tmp, `spec-${count++}.json`);
    writeFileSync(file, JSON.stringify(doc));
    return parseSpec(file);
  };

  describe.each(['3.0.3', '3.1.0'])('OpenAPI %s', (openapi) => {
    describe('a public-client SDK', () => {
      /** The scope of a public-client SDK, as `verify --public-client` makes it. */
      const scopeOf = (spec: ApiSpec): ApiSpec =>
        compatScopeSpec(toPublicClientSurface(spec, undefined).spec, { publicClient: true });
      const messages = async (oldDoc: Doc, newDoc: Doc, withDocument = true): Promise<string[]> => {
        const document = await parse(newDoc);
        return runStalenessCheck(
          baseline,
          scopeOf(await parse(oldDoc)),
          scopeOf(document),
          LANG,
          undefined,
          undefined,
          withDocument ? { spec: document, publicClient: true } : undefined,
        ).violations.map((v) => v.message);
      };

      it('says that a symbol left the public-client surface when the document has it', async () => {
        expect(await messages(docOf(openapi, true), docOf(openapi, false))).toEqual([
          `Class \`Admin\` ${OFF_SURFACE}`,
          `Interface \`Owner\` ${OFF_SURFACE}`,
          `Enum \`OwnerKind\` ${OFF_SURFACE}`,
        ]);
      });

      it('says that a symbol left the spec when the document does not have it', async () => {
        const without = docOf(openapi, false);
        delete without.paths['/admin/owners'];
        delete without.components.schemas.Owner;
        delete without.components.schemas.OwnerKind;

        expect(await messages(docOf(openapi, true), without)).toEqual([
          `Class \`Admin\` ${GONE}`,
          `Interface \`Owner\` ${GONE}`,
          `Enum \`OwnerKind\` ${GONE}`,
        ]);
      });

      it('says that a type left the surface when the document has it with no reader', async () => {
        const orphaned = docOf(openapi, false);
        delete orphaned.paths['/admin/owners'];

        expect(await messages(docOf(openapi, true), orphaned)).toEqual([
          `Class \`Admin\` ${GONE}`,
          `Interface \`Owner\` ${OFF_SURFACE}`,
          `Enum \`OwnerKind\` ${OFF_SURFACE}`,
        ]);
      });

      it('gives the message of before to a caller that gives no document', async () => {
        expect(await messages(docOf(openapi, true), docOf(openapi, false), false)).toEqual([
          `Class \`Admin\` ${GONE}`,
          `Interface \`Owner\` ${GONE}`,
          `Enum \`OwnerKind\` ${GONE}`,
        ]);
      });
    });

    describe('a full SDK whose scope holds the types that the run writes', () => {
      /** The scope that holds only the types that a full run gives the emitter. */
      const writtenBy = (spec: ApiSpec): ApiSpec => reachableSpecOf(spec);
      /**
       * `GET /orphans` of the service `Orphans` reads `Orphan`, and `Orphan`
       * reads `OrphanKind`.
       * `AuditEvent` has no reader. A full run writes it all the same,
       * because it is a discriminated model.
       */
      const withOrphan = (reader: boolean): Doc => {
        const doc = docOf(openapi, false);
        if (reader) {
          doc.paths['/orphans'] = { get: { operationId: 'listOrphans', tags: ['Orphans'], responses: list('Orphan') } };
        }
        doc.components.schemas.Orphan = object({ id: str, kind: ref('OrphanKind') });
        doc.components.schemas.OrphanKind = { type: 'string', enum: ['a', 'b'] };
        doc.components.schemas.AuditEvent = object({ event: constant(openapi, 'audit') }, { required: ['event'] });
        return doc;
      };
      const messages = async (oldDoc: Doc, newDoc: Doc, withDocument = true): Promise<string[]> => {
        const document = await parse(newDoc);
        return runStalenessCheck(
          baseline,
          writtenBy(await parse(oldDoc)),
          writtenBy(document),
          LANG,
          undefined,
          undefined,
          withDocument ? { spec: document } : undefined,
        ).violations.map((v) => v.message);
      };

      it('writes no file for a type that no operation reads', async () => {
        const written = writtenBy(await parse(withOrphan(false)));
        expect(written.models.map((m) => m.name)).toEqual(['Pet', 'Owner', 'AuditEvent']);
        expect(written.enums.map((e) => e.name)).toEqual(['OwnerKind']);
      });

      it('says that no operation reads a type that lost its last reader and is in the document', async () => {
        expect(await messages(withOrphan(true), withOrphan(false))).toEqual([
          // The service left the document.
          `Class \`Orphans\` ${GONE}`,
          `Interface \`Orphan\` ${NO_READER}`,
          `Enum \`OrphanKind\` ${NO_READER}`,
        ]);
      });

      it('says that a type left the spec when the document does not have it', async () => {
        expect(await messages(withOrphan(true), docOf(openapi, false))).toEqual([
          `Class \`Orphans\` ${GONE}`,
          `Interface \`Orphan\` ${GONE}`,
          `Enum \`OrphanKind\` ${GONE}`,
          `Interface \`AuditEvent\` ${GONE}`,
        ]);
      });

      it('gives the message of before to a caller that gives no document', async () => {
        expect(await messages(withOrphan(true), withOrphan(false), false)).toEqual([
          `Class \`Orphans\` ${GONE}`,
          `Interface \`Orphan\` ${GONE}`,
          `Enum \`OrphanKind\` ${GONE}`,
        ]);
      });

      it('finds nothing more with the scope of today, which holds each type of the document', async () => {
        // `verify` without `--public-client` reads the document itself as
        // the scope. A type with no reader is then not stale.
        const document = await parse(withOrphan(false));
        const stale = runStalenessCheck(baseline, await parse(withOrphan(true)), document, LANG, undefined, undefined, {
          spec: document,
        });
        expect(stale.violations.map((v) => v.message)).toEqual([`Class \`Orphans\` ${GONE}`]);
      });
    });
  });
});
