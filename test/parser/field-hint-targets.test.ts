import { describe, it, expect, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import type { FieldHintTargets } from '../../src/ir/field-hints.js';
import type { ApiSpec } from '../../src/ir/types.js';

// Follow-up of #823. The parser applies `fieldHints` two times: before and
// after it folds the inline error bodies onto shared models. It reads an
// entry that names no model for no field, and gives no message. It now gives
// `onFieldHintTargets` the models that the keys named, so that a later step
// can tell a key that the parser read from a key with a typing error
// (`validateFieldHints`).

type Doc = Record<string, unknown>;
const str = { type: 'string' };
const obj = (properties: Record<string, unknown>, required = Object.keys(properties)): Doc => ({
  type: 'object',
  properties,
  required,
});
const json = (schema: Doc) => ({ 'application/json': { schema } });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

/** `GET /<name>/{id}` (`get<Name>`) that returns `Note`, with the given other responses. */
const getOp = (name: string, responses: Doc): Doc => ({
  [`/${name}/{id}`]: {
    get: {
      operationId: `get${name[0].toUpperCase()}${name.slice(1)}`,
      parameters: [{ name: 'id', in: 'path', required: true, schema: str }],
      responses: { '200': { description: 'ok', content: json(ref('Note')) }, ...responses },
    },
  },
});
const notFound = (schema: Doc): Doc => ({ '404': { description: 'nf', content: json(schema) } });
const doc = (openapi: string, paths: Doc, schemas: Doc = {}): Doc => ({
  openapi,
  info: { title: 'field hint targets', version: '1' },
  paths,
  components: { schemas: { Note: obj({ title: str, body: str }, ['title']), ...schemas } },
});

interface Parsed {
  ir: ApiSpec;
  /** What `onFieldHintTargets` got, one entry for each call. */
  calls: FieldHintTargets[];
}

async function parse(spec: Doc, options: Parameters<typeof parseSpec>[1] = {}): Promise<Parsed> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-field-hint-targets-'));
  const file = path.join(dir, 'spec.json');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const calls: FieldHintTargets[] = [];
  try {
    await fs.writeFile(file, JSON.stringify(spec), 'utf-8');
    const ir = await parseSpec(file, { ...options, onFieldHintTargets: (targets) => void calls.push(targets) });
    return { ir, calls };
  } finally {
    warn.mockRestore();
    await fs.rm(dir, { recursive: true });
  }
}
const modelNames = (ir: ApiSpec): string[] => ir.models.map((m) => m.name).sort();

describe.each(['3.0.3', '3.1.0'])(
  'onFieldHintTargets: the models that the keys of fieldHints name, OpenAPI %s',
  (v) => {
    const message = (): Doc => obj({ message: str, hint: str }, ['message']);
    const twoBodies = (): Doc =>
      doc(
        v,
        { ...getOp('pets', notFound(message())), ...getOp('notes', notFound(message())) },
        { Pet: obj({ id: str }) },
      );

    it('gets one record for each call, with each key that names a model and the fields of that model', async () => {
      const { calls } = await parse(twoBodies(), {
        fieldHints: { Note: { title: 'heading' }, Pet: {}, Nope: { title: 'x' }, note: { title: 'x' } },
      });
      // `Nope` and `note` name no model: they are not in the record.
      expect(calls).toEqual([{ Note: ['title', 'body'], Pet: ['id'] }]);
    });

    it('gets an empty record when no key names a model, and when the call has no fieldHints', async () => {
      expect((await parse(twoBodies(), { fieldHints: { Nope: { title: 'x' } } })).calls).toEqual([{}]);
      expect((await parse(twoBodies(), { fieldHints: {} })).calls).toEqual([{}]);
      expect((await parse(twoBodies())).calls).toEqual([{}]);
    });

    it('holds the fields of the model, not the fields that the entry names', async () => {
      const { calls, ir } = await parse(twoBodies(), { fieldHints: { Note: { titel: 'heading', body: 'text' } } });
      expect(calls).toEqual([{ Note: ['title', 'body'] }]);
      // The parser reads the entry with the typing error for no field, with no message.
      expect(ir.models.find((m) => m.name === 'Note')?.fields.map((f) => f.domainName)).toEqual([undefined, 'text']);
    });

    it('holds the name of an error body that the parser folds after it read the hint', async () => {
      const { calls, ir } = await parse(twoBodies(), {
        fieldHints: { GetPetsError404: { message: 'detail' }, GetNotesError404: { message: 'detail' } },
      });
      // The two bodies are one shared model. Its name shows the domain name.
      expect(modelNames(ir)).toEqual(['ErrorBodyWithMessageAsDetail', 'Note', 'Pet']);
      expect(ir.models.find((m) => m.name === 'ErrorBodyWithMessageAsDetail')?.fields[0].domainName).toBe('detail');
      // The record holds the two names that the spec does not hold.
      expect(calls).toEqual([{ GetPetsError404: ['message', 'hint'], GetNotesError404: ['message', 'hint'] }]);
    });

    it('holds the name of the shared model for a key that names it', async () => {
      const { calls, ir } = await parse(twoBodies(), { fieldHints: { ErrorBody: { message: 'detail' } } });
      expect(modelNames(ir)).toEqual(['ErrorBody', 'Note', 'Pet']);
      expect(calls).toEqual([{ ErrorBody: ['message', 'hint'] }]);
    });

    it('holds a folded body and the shared model, each with its own fields', async () => {
      // One body has one more field. The shared model has the fields of the two.
      const spec = doc(v, {
        ...getOp('pets', notFound(obj({ message: str, hint: str }, ['message']))),
        ...getOp('notes', notFound(obj({ message: str, trace: str }, ['message']))),
      });
      const { calls, ir } = await parse(spec, {
        fieldHints: { GetPetsError404: { hint: 'tip' }, ErrorBody: { trace: 'traceId' } },
      });
      expect(modelNames(ir)).toEqual(['ErrorBody', 'Note']);
      expect(calls).toEqual([{ GetPetsError404: ['message', 'hint'], ErrorBody: ['message', 'trace', 'hint'] }]);
      expect(ir.models.find((m) => m.name === 'ErrorBody')?.fields.map((f) => [f.name, f.domainName])).toEqual([
        ['message', undefined],
        ['trace', 'traceId'],
        ['hint', 'tip'],
      ]);
    });

    it('holds one list for a model that the parser reads two times', async () => {
      // `Note` is a model before and after the fold: the parser reads its key in the two passes.
      const { calls } = await parse(twoBodies(), { fieldHints: { Note: { body: 'text' } } });
      expect(calls).toEqual([{ Note: ['title', 'body'] }]);
    });

    it('holds the bodies as the document writes them when the parser does not fold them', async () => {
      const { calls, ir } = await parse(twoBodies(), {
        collapseErrorBodies: false,
        fieldHints: { GetPetsError404: { message: 'detail' }, ErrorBody: { message: 'detail' } },
      });
      expect(modelNames(ir)).toEqual(['GetNotesError404', 'GetPetsError404', 'Note', 'Pet']);
      expect(calls).toEqual([{ GetPetsError404: ['message', 'hint'] }]);
    });

    it('does not change the spec: a call with the option gives the spec of a call without it', async () => {
      const fieldHints = { GetPetsError404: { message: 'detail' }, Note: { title: 'heading' }, Nope: { x: 'y' } };
      const withOption = await parse(twoBodies(), { fieldHints });
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-field-hint-targets-'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const file = path.join(dir, 'spec.json');
        await fs.writeFile(file, JSON.stringify(twoBodies()), 'utf-8');
        expect(await parseSpec(file, { fieldHints })).toEqual(withOption.ir);
      } finally {
        warn.mockRestore();
        await fs.rm(dir, { recursive: true });
      }
    });
  },
);
