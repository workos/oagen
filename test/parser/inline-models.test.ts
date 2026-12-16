import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { diffSpecs } from '../../src/differ/diff.js';
import { parseSpec } from '../../src/parser/parse.js';
import { nameInlineVariantEntries, schemaToTypeRef, type SchemaObject } from '../../src/parser/schemas.js';
import {
  MAX_ELEMENT_CONTEXT_ATTEMPTS,
  deepModelFingerprint,
  elementContextDecision,
  extractInlineModelsFromProperties,
  extractInlineModelsFromSchemas,
  firstFreeElementContext,
  isContestedTitle,
  markContestedTitles,
  mintedInlineNameEntries,
  sentOnlyComponentNames,
} from '../../src/parser/inline-models.js';
import {
  collectModelRefs,
  collectResponseBodyTypes,
  collectResponseHeaders,
  collectWebhookTypeRefs,
  walkTypeRef,
  type ApiSpec,
  type Model,
  type Operation,
  type TypeRef,
} from '../../src/ir/types.js';
// These tests pin the per-operation error body naming (`<Op>Error<code>`) that
// the collapse pass folds onto shared models by default
// (src/parser/collapse-error-bodies.ts); they parse with
// `collapseErrorBodies: false` to keep exercising it.

/** A cursor parameter, so a list envelope is unwrapped for the iterator it drives (#309). */
const afterParam = [{ name: 'after', in: 'query', schema: { type: 'string' } }];

// The two shapes from workos/oagen#187: an array whose `items.oneOf` lists
// inline object variants, and a map whose `additionalProperties` value is an
// inline object. Both are referenced by name from the field TypeRef and must
// be extracted as models under exactly those names.
const circle: SchemaObject = {
  type: 'object',
  properties: { kind: { type: 'string', const: 'circle' }, radius: { type: 'number' } },
  required: ['kind', 'radius'],
};
const square: SchemaObject = {
  type: 'object',
  properties: { kind: { type: 'string', const: 'square' }, side: { type: 'number' } },
  required: ['kind', 'side'],
};
const drawingProperties: Record<string, SchemaObject> = {
  shapes: { type: 'array', items: { oneOf: [circle, square] } },
  layers: {
    type: 'object',
    additionalProperties: { type: 'object', properties: { visible: { type: 'boolean' } } },
  },
};

/** Write a spec object to a temp JSON file, parse it, return the IR. */
async function parseTempSpec(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-inline-models-'));
  const specFile = path.join(tmpDir, 'spec.json');
  try {
    await fs.writeFile(specFile, JSON.stringify(spec), 'utf-8');
    return await parseSpec(specFile, { collapseErrorBodies: false });
  } finally {
    await fs.rm(tmpDir, { recursive: true });
  }
}

function fieldTypesByModel(models: Model[]): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    models.map((model) => [model.name, Object.fromEntries(model.fields.map((field) => [field.name, field.type]))]),
  );
}

describe('inline models reached through array items and map values (#187)', () => {
  it('extracts every model an inline request body references, with no unresolved refs', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec({
        openapi: '3.1.0',
        info: { title: 'repro', version: '1' },
        paths: {
          '/drawings': {
            post: {
              operationId: 'createDrawing',
              requestBody: {
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: drawingProperties, required: ['shapes', 'layers'] },
                  },
                },
              },
              responses: { '204': { description: 'ok' } },
            },
          },
        },
      });

      expect(warnSpy).not.toHaveBeenCalled();
      expect(fieldTypesByModel(ir.models)).toMatchInlineSnapshot(`
        {
          "CreateDrawingRequest": {
            "layers": {
              "kind": "map",
              "valueType": {
                "kind": "model",
                "name": "CreateDrawingRequestLayer",
              },
            },
            "shapes": {
              "items": {
                "compositionKind": "oneOf",
                "discriminator": {
                  "mapping": {
                    "circle": "CreateDrawingRequestShape",
                    "square": "SquareCreateDrawingRequestShape",
                  },
                  "property": "kind",
                },
                "kind": "union",
                "variants": [
                  {
                    "kind": "model",
                    "name": "CreateDrawingRequestShape",
                  },
                  {
                    "kind": "model",
                    "name": "SquareCreateDrawingRequestShape",
                  },
                ],
              },
              "kind": "array",
            },
          },
          "CreateDrawingRequestLayer": {
            "visible": {
              "kind": "primitive",
              "type": "boolean",
            },
          },
          "CreateDrawingRequestShape": {
            "kind": {
              "kind": "literal",
              "value": "circle",
            },
            "radius": {
              "kind": "primitive",
              "type": "number",
            },
          },
          "SquareCreateDrawingRequestShape": {
            "kind": {
              "kind": "literal",
              "value": "square",
            },
            "side": {
              "kind": "primitive",
              "type": "number",
            },
          },
        }
      `);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('extracts the same shapes from a component schema', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec({
        openapi: '3.1.0',
        info: { title: 'repro', version: '1' },
        paths: {},
        components: {
          schemas: {
            Drawing: { type: 'object', properties: drawingProperties, required: ['shapes', 'layers'] },
          },
        },
      });

      expect(warnSpy).not.toHaveBeenCalled();
      expect(ir.models.map((model) => model.name).sort()).toEqual([
        'Drawing',
        'DrawingLayer',
        'DrawingShape',
        'SquareDrawingShape',
      ]);

      const shapes = ir.models.find((model) => model.name === 'Drawing')?.fields.find((f) => f.name === 'shapes');
      expect(shapes?.type).toEqual({
        kind: 'array',
        items: {
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [
            { kind: 'model', name: 'DrawingShape' },
            { kind: 'model', name: 'SquareDrawingShape' },
          ],
          discriminator: { property: 'kind', mapping: { circle: 'DrawingShape', square: 'SquareDrawingShape' } },
        },
      });
      const layers = ir.models.find((model) => model.name === 'Drawing')?.fields.find((f) => f.name === 'layers');
      expect(layers?.type).toEqual({ kind: 'map', valueType: { kind: 'model', name: 'DrawingLayer' } });
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('schemaToTypeRef map values', () => {
  const layerValue: SchemaObject = { type: 'object', properties: { visible: { type: 'boolean' } } };

  it('qualifies an inline object value by the parent and singularizes the field, like array items', () => {
    expect(
      schemaToTypeRef({ type: 'object', additionalProperties: layerValue }, 'layers', 'CreateDrawingRequest'),
    ).toEqual({ kind: 'map', valueType: { kind: 'model', name: 'CreateDrawingRequestLayer' } });
    expect(
      schemaToTypeRef({ type: 'object', patternProperties: { '^x-': layerValue } }, 'layers', 'CreateDrawingRequest'),
    ).toEqual({ kind: 'map', valueType: { kind: 'model', name: 'CreateDrawingRequestLayer' } });
    // Same rule as array items: without a parent the name is the bare field.
    expect(schemaToTypeRef({ type: 'object', additionalProperties: layerValue }, 'layers')).toEqual({
      kind: 'map',
      valueType: { kind: 'model', name: 'Layers' },
    });
    expect(schemaToTypeRef({ type: 'array', items: layerValue }, 'layers')).toEqual({
      kind: 'array',
      items: { kind: 'model', name: 'Layers' },
    });
  });

  it('keeps `additionalProperties: {}` and `true` as unknown values', () => {
    expect(schemaToTypeRef({ type: 'object', additionalProperties: {} }, 'layers', 'CreateDrawingRequest')).toEqual({
      kind: 'map',
      valueType: { kind: 'primitive', type: 'unknown' },
    });
    expect(schemaToTypeRef({ type: 'object', additionalProperties: true }, 'layers', 'CreateDrawingRequest')).toEqual({
      kind: 'map',
      valueType: { kind: 'primitive', type: 'unknown' },
    });
  });

  it('keeps the parent through nullable wrappers', () => {
    const expected = {
      kind: 'nullable',
      inner: { kind: 'map', valueType: { kind: 'model', name: 'CreateDrawingRequestLayer' } },
    };
    expect(
      schemaToTypeRef({ type: ['object', 'null'], additionalProperties: layerValue }, 'layers', 'CreateDrawingRequest'),
    ).toEqual(expected);
    expect(
      schemaToTypeRef(
        { type: 'object', nullable: true, additionalProperties: layerValue },
        'layers',
        'CreateDrawingRequest',
      ),
    ).toEqual(expected);
  });
});

describe('extractInlineModelsFromProperties', () => {
  function extract(properties: Record<string, SchemaObject>, parentName = 'CreateDrawingRequest'): Model[] {
    const results: Model[] = [];
    extractInlineModelsFromProperties({ type: 'object', properties }, results, parentName);
    return results;
  }

  it('extracts array oneOf variants under the names the union references, and recurses into them', () => {
    const circleWithCenter: SchemaObject = {
      ...circle,
      properties: {
        ...circle.properties,
        center: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
      },
    };
    const shapes: SchemaObject = { type: 'array', items: { oneOf: [circleWithCenter, square] } };

    const models = extract({ shapes });
    expect(models.map((model) => model.name)).toEqual([
      'CreateDrawingRequestShape',
      'CreateDrawingRequestShapeCenter',
      'SquareCreateDrawingRequestShape',
    ]);

    // Every name the field's union points at must be one of the extracted models.
    const ref = schemaToTypeRef(shapes, 'shapes', 'CreateDrawingRequest');
    const referenced =
      ref.kind === 'array' && ref.items.kind === 'union' ? Object.values(ref.items.discriminator?.mapping ?? {}) : [];
    expect(referenced).toEqual(['CreateDrawingRequestShape', 'SquareCreateDrawingRequestShape']);
    expect(fieldTypesByModel(models)).toMatchInlineSnapshot(`
      {
        "CreateDrawingRequestShape": {
          "center": {
            "kind": "model",
            "name": "CreateDrawingRequestShapeCenter",
          },
          "kind": {
            "kind": "literal",
            "value": "circle",
          },
          "radius": {
            "kind": "primitive",
            "type": "number",
          },
        },
        "CreateDrawingRequestShapeCenter": {
          "x": {
            "kind": "primitive",
            "type": "number",
          },
          "y": {
            "kind": "primitive",
            "type": "number",
          },
        },
        "SquareCreateDrawingRequestShape": {
          "kind": {
            "kind": "literal",
            "value": "square",
          },
          "side": {
            "kind": "primitive",
            "type": "number",
          },
        },
      }
    `);
  });

  it('extracts map values: inline objects, arrays of inline objects, and patternProperties', () => {
    const tile: SchemaObject = { type: 'object', properties: { url: { type: 'string' } } };
    const models = extract({
      layers: drawingProperties.layers!,
      tiles: { type: 'object', additionalProperties: { type: 'array', items: tile } },
      patterns: { type: 'object', patternProperties: { '^x-': tile } },
    });
    expect(models.map((model) => model.name)).toEqual([
      'CreateDrawingRequestLayer',
      'CreateDrawingRequestTile',
      'CreateDrawingRequestPattern',
    ]);
    expect(
      schemaToTypeRef(
        { type: 'object', additionalProperties: { type: 'array', items: tile } },
        'tiles',
        'CreateDrawingRequest',
      ),
    ).toEqual({
      kind: 'map',
      valueType: { kind: 'array', items: { kind: 'model', name: 'CreateDrawingRequestTile' } },
    });
  });

  it('extracts nothing for maps of unknown, primitive, or $ref values', () => {
    const models = extract({
      anything: { type: 'object', additionalProperties: {} },
      flags: { type: 'object', additionalProperties: true },
      counts: { type: 'object', additionalProperties: { type: 'integer' } },
      gadgets: { type: 'object', additionalProperties: { $ref: '#/components/schemas/Gadget' } },
    });
    expect(models).toEqual([]);
  });

  it('still extracts a plain array of inline objects by the singularized field name', () => {
    const models = extract({
      points: { type: 'array', items: { type: 'object', properties: { x: { type: 'number' } } } },
    });
    expect(models.map((model) => model.name)).toEqual(['CreateDrawingRequestPoint']);
  });

  it('walks component schemas through extractInlineModelsFromSchemas', () => {
    const models = extractInlineModelsFromSchemas({
      Drawing: { type: 'object', properties: drawingProperties },
    });
    expect(models.map((model) => model.name)).toEqual(['DrawingShape', 'SquareDrawingShape', 'DrawingLayer']);
  });
});

describe('nullable fields keep their inline models', () => {
  const object: SchemaObject = { type: 'object', properties: { visible: { type: 'boolean' } } };
  const fieldTypes = (ir: Awaited<ReturnType<typeof parseSpec>>, modelName: string): Record<string, unknown> =>
    fieldTypesByModel(ir.models)[modelName] ?? {};

  // Each form is what `schemaToTypeRef` unwraps as nullable; the extractor
  // must see through the same wrapper or the model behind the reference is
  // never emitted.
  const forms: Array<{ form: string; openapi: string; wrap: (schema: SchemaObject) => SchemaObject }> = [
    {
      form: 'OAS 3.1 `type: [X, "null"]`',
      openapi: '3.1.0',
      wrap: (schema) => ({ ...schema, type: [schema.type as string, 'null'] }),
    },
    { form: 'OAS 3.0 `nullable: true`', openapi: '3.0.3', wrap: (schema) => ({ ...schema, nullable: true }) },
    {
      form: '`oneOf: [X, { type: "null" }]`',
      openapi: '3.1.0',
      wrap: (schema) => ({ oneOf: [schema, { type: 'null' }] }),
    },
  ];

  it.each(forms)(
    '$form: nullable object, array of objects, map of objects, and map of nullable objects',
    async ({ openapi, wrap }) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const ir = await parseTempSpec({
          openapi,
          info: { title: 'nullable', version: '1' },
          paths: {},
          components: {
            schemas: {
              Thing: {
                type: 'object',
                properties: {
                  widget: wrap(object),
                  shapes: wrap({ type: 'array', items: object }),
                  layers: wrap({ type: 'object', additionalProperties: object }),
                  tiles: { type: 'object', additionalProperties: wrap(object) },
                },
              },
            },
          },
        });

        expect(warnSpy).not.toHaveBeenCalled();
        expect(fieldTypes(ir, 'Thing')).toEqual({
          widget: { kind: 'nullable', inner: { kind: 'model', name: 'ThingWidget' } },
          shapes: { kind: 'nullable', inner: { kind: 'array', items: { kind: 'model', name: 'ThingShape' } } },
          layers: { kind: 'nullable', inner: { kind: 'map', valueType: { kind: 'model', name: 'ThingLayer' } } },
          tiles: { kind: 'map', valueType: { kind: 'nullable', inner: { kind: 'model', name: 'ThingTile' } } },
        });
        const visible = { visible: { kind: 'primitive', type: 'boolean' } };
        expect(fieldTypes(ir, 'ThingWidget')).toEqual(visible);
        expect(fieldTypes(ir, 'ThingShape')).toEqual(visible);
        expect(fieldTypes(ir, 'ThingLayer')).toEqual(visible);
        expect(fieldTypes(ir, 'ThingTile')).toEqual(visible);
      } finally {
        warnSpy.mockRestore();
      }
    },
  );
});

describe('oneOf variants without a shared const field', () => {
  const byRadius: SchemaObject = { type: 'object', properties: { radius: { type: 'number' } } };
  const bySide: SchemaObject = { type: 'object', properties: { side: { type: 'number' } } };
  const byPoints: SchemaObject = { type: 'object', properties: { points: { type: 'integer' } } };

  function unionVariantNames(ref: unknown): string[] {
    const union = (ref as { kind: string; items?: unknown }).kind === 'array' ? (ref as { items: unknown }).items : ref;
    return ((union as { variants: Array<{ name: string }> }).variants ?? []).map((v) => v.name);
  }

  it('names the TypeRef variants from their distinguishing property, matching the extractor', () => {
    const union = schemaToTypeRef({ oneOf: [byRadius, bySide, byPoints] }, 'shape', 'Drawing');
    expect(unionVariantNames(union)).toEqual(['DrawingShape', 'DrawingShapeWithSide', 'DrawingShapeWithPoints']);
    expect(unionVariantNames(schemaToTypeRef({ anyOf: [byRadius, bySide] }, 'shape', 'Drawing'))).toEqual([
      'DrawingShape',
      'DrawingShapeWithSide',
    ]);

    const results: Model[] = [];
    extractInlineModelsFromProperties(
      { type: 'object', properties: { shape: { oneOf: [byRadius, bySide, byPoints] } } },
      results,
      'Drawing',
    );
    expect(results.map((model) => model.name)).toEqual([
      'DrawingShape',
      'DrawingShapeWithSide',
      'DrawingShapeWithPoints',
    ]);
  });

  it('agrees at field level and array-item level in a component schema', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec({
        openapi: '3.1.0',
        info: { title: 'variants', version: '1' },
        paths: {},
        components: {
          schemas: {
            Drawing: {
              type: 'object',
              properties: {
                shape: { oneOf: [byRadius, bySide] },
                markers: { type: 'array', items: { oneOf: [byRadius, bySide] } },
              },
            },
          },
        },
      });

      expect(warnSpy).not.toHaveBeenCalled();
      const drawing = fieldTypesByModel(ir.models)['Drawing']!;
      expect(unionVariantNames(drawing['shape'])).toEqual(['DrawingShape', 'DrawingShapeWithSide']);
      expect(unionVariantNames(drawing['markers'])).toEqual(['DrawingMarker', 'DrawingMarkerWithSide']);
      expect(ir.models.map((model) => model.name).sort()).toEqual([
        'Drawing',
        'DrawingMarker',
        'DrawingMarkerWithSide',
        'DrawingShape',
        'DrawingShapeWithSide',
      ]);
      expect(fieldTypesByModel(ir.models)['DrawingShapeWithSide']).toEqual({
        side: { kind: 'primitive', type: 'number' },
      });
      expect(fieldTypesByModel(ir.models)['DrawingMarkerWithSide']).toEqual({
        side: { kind: 'primitive', type: 'number' },
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('agrees for an array of variants in an inline request body', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec({
        openapi: '3.1.0',
        info: { title: 'variants', version: '1' },
        paths: {
          '/drawings': {
            post: {
              operationId: 'createDrawing',
              requestBody: {
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: { markers: { type: 'array', items: { oneOf: [byRadius, bySide] } } },
                    },
                  },
                },
              },
              responses: { '204': { description: 'ok' } },
            },
          },
        },
      });

      expect(warnSpy).not.toHaveBeenCalled();
      const body = fieldTypesByModel(ir.models)['CreateDrawingRequest']!;
      expect(unionVariantNames(body['markers'])).toEqual([
        'CreateDrawingRequestMarker',
        'CreateDrawingRequestMarkerWithSide',
      ]);
      expect(ir.models.map((model) => model.name).sort()).toEqual([
        'CreateDrawingRequest',
        'CreateDrawingRequestMarker',
        'CreateDrawingRequestMarkerWithSide',
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('nullable inline union variants keep their wrapper', () => {
  const byRadius: SchemaObject = { type: 'object', properties: { radius: { type: 'number' } } };
  const bySide: SchemaObject = { type: 'object', properties: { side: { type: 'number' } } };

  // A variant that admits null on its own must be referenced as
  // `nullable<model>` under the name the extractor emits for it — with a
  // const discriminator (`shape`) and without one (`markers`, named from the
  // variant's distinguishing property).
  const forms: Array<{ form: string; openapi: string; wrap: (schema: SchemaObject) => SchemaObject }> = [
    { form: 'OAS 3.1 `type: ["object", "null"]`', openapi: '3.1.0', wrap: (s) => ({ ...s, type: ['object', 'null'] }) },
    { form: 'OAS 3.0 `nullable: true`', openapi: '3.0.3', wrap: (s) => ({ ...s, nullable: true }) },
  ];

  it.each(forms)('$form variant at field level and array-item level', async ({ openapi, wrap }) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec({
        openapi,
        info: { title: 'nullable variants', version: '1' },
        paths: {},
        components: {
          schemas: {
            Drawing: {
              type: 'object',
              properties: {
                shape: { oneOf: [circle, wrap(square)] },
                markers: { type: 'array', items: { oneOf: [byRadius, wrap(bySide)] } },
              },
            },
          },
        },
      });

      expect(warnSpy).not.toHaveBeenCalled();
      const drawing = fieldTypesByModel(ir.models)['Drawing']!;
      expect(drawing['shape']).toEqual({
        kind: 'union',
        compositionKind: 'oneOf',
        variants: [
          { kind: 'model', name: 'DrawingShape' },
          { kind: 'nullable', inner: { kind: 'model', name: 'SquareDrawingShape' } },
        ],
        discriminator: { property: 'kind', mapping: { circle: 'DrawingShape', square: 'SquareDrawingShape' } },
      });
      expect(drawing['markers']).toEqual({
        kind: 'array',
        items: {
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [
            { kind: 'model', name: 'DrawingMarker' },
            { kind: 'nullable', inner: { kind: 'model', name: 'DrawingMarkerWithSide' } },
          ],
        },
      });
      expect(ir.models.map((model) => model.name).sort()).toEqual([
        'Drawing',
        'DrawingMarker',
        'DrawingMarkerWithSide',
        'DrawingShape',
        'SquareDrawingShape',
      ]);
      expect(fieldTypesByModel(ir.models)['SquareDrawingShape']).toEqual({
        kind: { kind: 'literal', value: 'square' },
        side: { kind: 'primitive', type: 'number' },
      });
      expect(fieldTypesByModel(ir.models)['DrawingMarkerWithSide']).toEqual({
        side: { kind: 'primitive', type: 'number' },
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('wraps the ref for anyOf too, and still extracts the variant', () => {
    const nullableSide: SchemaObject = { ...bySide, type: ['object', 'null'] };
    expect(schemaToTypeRef({ anyOf: [byRadius, nullableSide] }, 'shape', 'Drawing')).toEqual({
      kind: 'union',
      compositionKind: 'anyOf',
      variants: [
        { kind: 'model', name: 'DrawingShape' },
        { kind: 'nullable', inner: { kind: 'model', name: 'DrawingShapeWithSide' } },
      ],
    });
    const results: Model[] = [];
    extractInlineModelsFromProperties(
      { type: 'object', properties: { shape: { anyOf: [byRadius, nullableSide] } } },
      results,
      'Drawing',
    );
    expect(results.map((model) => model.name)).toEqual(['DrawingShape', 'DrawingShapeWithSide']);
  });
});

describe('nested inline objects under later union variants', () => {
  const center: SchemaObject = { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } };
  const withRadius: SchemaObject = { type: 'object', properties: { radius: { type: 'number' }, center } };
  const withSide: SchemaObject = { type: 'object', properties: { side: { type: 'number' }, center } };
  const num = { kind: 'primitive', type: 'number' };
  const point = { x: num, y: num };

  /** Every model name referenced from any field of any model. */
  function referencedModelNames(models: Model[]): Set<string> {
    const names = new Set<string>();
    for (const model of models) {
      for (const field of model.fields) walkTypeRef(field.type, { model: (ref) => void names.add(ref.name) });
    }
    return names;
  }

  // The component-schema path (`extractNestedSchema`) and the field extractor
  // must agree on the name of an inline object nested under variant N:
  // `<VariantN>Child`, never `<Variant0>Child`.
  const forms: Array<{ form: string; nullable: boolean; wrap: (schema: SchemaObject) => SchemaObject }> = [
    { form: 'plain', nullable: false, wrap: (s) => s },
    { form: 'nullable `type: ["object", "null"]`', nullable: true, wrap: (s) => ({ ...s, type: ['object', 'null'] }) },
  ];

  it.each(forms)('$form second variant at field level and array-item level', async ({ nullable, wrap }) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec({
        openapi: '3.1.0',
        info: { title: 'nested variants', version: '1' },
        paths: {},
        components: {
          schemas: {
            Thing: {
              type: 'object',
              properties: {
                shape: { oneOf: [withRadius, wrap(withSide)] },
                markers: { type: 'array', items: { oneOf: [withRadius, wrap(withSide)] } },
              },
            },
          },
        },
      });

      expect(warnSpy).not.toHaveBeenCalled();
      const second = (name: string) =>
        nullable ? { kind: 'nullable', inner: { kind: 'model', name } } : { kind: 'model', name };
      const types = fieldTypesByModel(ir.models);
      expect(types['Thing']).toEqual({
        shape: {
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [{ kind: 'model', name: 'ThingShape' }, second('ThingShapeWithSide')],
        },
        markers: {
          kind: 'array',
          items: {
            kind: 'union',
            compositionKind: 'oneOf',
            variants: [{ kind: 'model', name: 'ThingMarker' }, second('ThingMarkerWithSide')],
          },
        },
      });
      expect(types['ThingShape']).toEqual({ radius: num, center: { kind: 'model', name: 'ThingShapeCenter' } });
      expect(types['ThingShapeWithSide']).toEqual({
        side: num,
        center: { kind: 'model', name: 'ThingShapeWithSideCenter' },
      });
      expect(types['ThingMarker']).toEqual({ radius: num, center: { kind: 'model', name: 'ThingMarkerCenter' } });
      expect(types['ThingMarkerWithSide']).toEqual({
        side: num,
        center: { kind: 'model', name: 'ThingMarkerWithSideCenter' },
      });
      for (const nested of [
        'ThingShapeCenter',
        'ThingShapeWithSideCenter',
        'ThingMarkerCenter',
        'ThingMarkerWithSideCenter',
      ]) {
        expect(types[nested]).toEqual(point);
      }
      expect(ir.models.map((model) => model.name).sort()).toEqual([
        'Thing',
        'ThingMarker',
        'ThingMarkerCenter',
        'ThingMarkerWithSide',
        'ThingMarkerWithSideCenter',
        'ThingShape',
        'ThingShapeCenter',
        'ThingShapeWithSide',
        'ThingShapeWithSideCenter',
      ]);

      // Every reference resolves, and no nested model is left orphaned.
      const referenced = referencedModelNames(ir.models);
      const known = new Set(ir.models.map((model) => model.name));
      expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
      expect([...known].filter((name) => name !== 'Thing' && !referenced.has(name))).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('multi-type inline union variants keep their other types', () => {
  const center: SchemaObject = { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } };
  const withRadius: SchemaObject = { type: 'object', properties: { radius: { type: 'number' }, center } };
  const objectOrString: SchemaObject = { type: ['object', 'string'], properties: { side: { type: 'number' }, center } };
  const objectOrIntegerOrNull: SchemaObject = {
    type: ['object', 'integer', 'null'],
    properties: { points: { type: 'integer' }, center },
  };
  const variants = [withRadius, objectOrString, objectOrIntegerOrNull];
  const num = { kind: 'primitive', type: 'number' };
  const int = { kind: 'primitive', type: 'integer' };
  const str = { kind: 'primitive', type: 'string' };

  // The named ref stands in for the `object` member only; the string and
  // integer alternatives survive exactly as schemaToTypeRef builds them for a
  // multi-type schema, and the names (from each variant's distinguishing
  // property) are the extractor's.
  const expectedUnion = (base: string) => ({
    kind: 'union',
    compositionKind: 'oneOf',
    variants: [
      { kind: 'model', name: base },
      { kind: 'union', variants: [{ kind: 'model', name: `${base}WithSide` }, str] },
      { kind: 'nullable', inner: { kind: 'union', variants: [{ kind: 'model', name: `${base}WithPoints` }, int] } },
    ],
  });

  it('at field level and array-item level, end to end', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec({
        openapi: '3.1.0',
        info: { title: 'multi-type variants', version: '1' },
        paths: {},
        components: {
          schemas: {
            Thing: {
              type: 'object',
              properties: {
                shape: { oneOf: variants },
                markers: { type: 'array', items: { oneOf: variants } },
              },
            },
          },
        },
      });

      expect(warnSpy).not.toHaveBeenCalled();
      const types = fieldTypesByModel(ir.models);
      expect(types['Thing']).toEqual({
        shape: expectedUnion('ThingShape'),
        markers: { kind: 'array', items: expectedUnion('ThingMarker') },
      });
      for (const base of ['ThingShape', 'ThingMarker']) {
        expect(types[base]).toEqual({ radius: num, center: { kind: 'model', name: `${base}Center` } });
        expect(types[`${base}WithSide`]).toEqual({
          side: num,
          center: { kind: 'model', name: `${base}WithSideCenter` },
        });
        expect(types[`${base}WithPoints`]).toEqual({
          points: int,
          center: { kind: 'model', name: `${base}WithPointsCenter` },
        });
        for (const suffix of ['', 'WithSide', 'WithPoints']) {
          expect(types[`${base}${suffix}Center`]).toEqual({ x: num, y: num });
        }
      }

      // Every reference resolves, and no model is left orphaned.
      const referenced = modelRefsIn(ir.models);
      const known = new Set(ir.models.map((model) => model.name));
      expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
      expect([...known].filter((name) => name !== 'Thing' && !referenced.has(name))).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('names the variants the way the extractor does, for anyOf too', () => {
    const results: Model[] = [];
    extractInlineModelsFromProperties({ type: 'object', properties: { shape: { oneOf: variants } } }, results, 'Thing');
    expect(results.map((model) => model.name)).toEqual([
      'ThingShape',
      'ThingShapeCenter',
      'ThingShapeWithSide',
      'ThingShapeWithSideCenter',
      'ThingShapeWithPoints',
      'ThingShapeWithPointsCenter',
    ]);
    expect(schemaToTypeRef({ anyOf: variants }, 'shape', 'Thing')).toEqual({
      ...expectedUnion('ThingShape'),
      compositionKind: 'anyOf',
    });
  });
});

/** Every model name referenced from any field of any model. */
function modelRefsIn(models: Model[]): Set<string> {
  const names = new Set<string>();
  for (const model of models) {
    for (const field of model.fields) walkTypeRef(field.type, { model: (ref) => void names.add(ref.name) });
  }
  return names;
}

describe('non-object members of multi-type union variants are named from the variant', () => {
  const point: SchemaObject = { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } };
  const withRadius: SchemaObject = { type: 'object', properties: { radius: { type: 'number' } } };
  const side = { side: { type: 'number' } };
  const num = { kind: 'primitive', type: 'number' };
  const model = (name: string) => ({ kind: 'model', name });
  const array = (items: unknown) => ({ kind: 'array', items });

  // For each case: the second variant's schema, the TypeRef of its non-object
  // member given the variant's name, and the models that member adds (all
  // named `<Variant>Item...`, never from the union's field).
  type MemberCase = {
    label: string;
    variant: SchemaObject;
    member: (variantName: string) => unknown;
    models: (variantName: string) => string[];
    nullable?: boolean;
    /** The field types of the model of the object member: `{ side }` when not given. */
    own?: (variantName: string) => Record<string, unknown>;
  };
  const cases: MemberCase[] = [
    {
      label: 'array member with inline object items',
      variant: { type: ['object', 'array'], properties: side, items: point },
      member: (v) => array(model(`${v}Item`)),
      models: (v) => [`${v}Item`],
    },
    {
      label: 'array member whose items nest another inline object',
      variant: {
        type: ['object', 'array'],
        properties: side,
        items: { type: 'object', properties: { x: { type: 'number' }, origin: point } },
      },
      member: (v) => array(model(`${v}Item`)),
      models: (v) => [`${v}Item`, `${v}ItemOrigin`],
    },
    {
      label: 'array member with oneOf items and no const field',
      variant: {
        type: ['object', 'array'],
        properties: side,
        items: { oneOf: [point, { type: 'object', properties: { label: { type: 'string' } } }] },
      },
      member: (v) =>
        array({ kind: 'union', compositionKind: 'oneOf', variants: [model(`${v}Item`), model(`${v}ItemWithLabel`)] }),
      models: (v) => [`${v}Item`, `${v}ItemWithLabel`],
    },
    {
      label: 'array member with const-discriminated oneOf items',
      variant: {
        type: ['object', 'array'],
        properties: side,
        items: {
          oneOf: [
            { type: 'object', properties: { kind: { type: 'string', const: 'dot' }, x: { type: 'number' } } },
            { type: 'object', properties: { kind: { type: 'string', const: 'tag' }, label: { type: 'string' } } },
          ],
        },
      },
      member: (v) =>
        array({
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [model(`${v}Item`), model(`Tag${v}Item`)],
          discriminator: { property: 'kind', mapping: { dot: `${v}Item`, tag: `Tag${v}Item` } },
        }),
      models: (v) => [`${v}Item`, `Tag${v}Item`],
    },
    {
      label: 'array member with $ref items',
      variant: { type: ['object', 'array'], properties: side, items: { $ref: '#/components/schemas/Gadget' } },
      member: () => array(model('Gadget')),
      models: () => [],
    },
    {
      label: 'nullable array member with inline object items',
      variant: { type: ['object', 'array', 'null'], properties: side, items: point },
      member: (v) => array(model(`${v}Item`)),
      models: (v) => [`${v}Item`],
      nullable: true,
    },
    {
      // `properties` make the object member a model, so `additionalProperties`
      // never turns it into a map; no `<Variant>Value` model exists. The
      // model has the catch-all field of a component of the same schema (#918).
      label: 'object member with properties and additionalProperties (not a map)',
      variant: { type: ['object', 'string'], properties: side, additionalProperties: point },
      member: () => ({ kind: 'primitive', type: 'string' }),
      models: (v) => [`${v}AdditionalProperty`],
      own: (v) => ({ side: num, additionalProperties: { kind: 'map', valueType: model(`${v}AdditionalProperty`) } }),
    },
  ];

  it.each(cases)('$label, at field level and array-item level', async ({ variant, member, models, nullable, own }) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const variants = [withRadius, variant];
      const ir = await parseTempSpec({
        openapi: '3.1.0',
        info: { title: 'variant members', version: '1' },
        paths: {},
        components: {
          schemas: {
            Gadget: { type: 'object', properties: { id: { type: 'string' } } },
            Thing: {
              type: 'object',
              properties: {
                shape: { oneOf: variants },
                markers: { type: 'array', items: { oneOf: variants } },
              },
            },
          },
        },
      });

      expect(warnSpy).not.toHaveBeenCalled();
      const types = fieldTypesByModel(ir.models);
      const second = (v: string) => {
        const union = { kind: 'union', variants: [model(v), member(v)] };
        return nullable ? { kind: 'nullable', inner: union } : union;
      };
      expect(types['Thing']).toEqual({
        shape: {
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [model('ThingShape'), second('ThingShapeWithSide')],
        },
        markers: array({
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [model('ThingMarker'), second('ThingMarkerWithSide')],
        }),
      });
      const fields = own ?? (() => ({ side: num }));
      expect(types['ThingShapeWithSide']).toEqual(fields('ThingShapeWithSide'));
      expect(types['ThingMarkerWithSide']).toEqual(fields('ThingMarkerWithSide'));
      expect(ir.models.map((m) => m.name).sort()).toEqual(
        [
          'Gadget',
          'Thing',
          'ThingShape',
          'ThingShapeWithSide',
          ...models('ThingShapeWithSide'),
          'ThingMarker',
          'ThingMarkerWithSide',
          ...models('ThingMarkerWithSide'),
        ].sort(),
      );
      expect(ir.models.some((m) => m.name.endsWith('Value'))).toBe(false);

      // Every reference resolves, and no inline model is left orphaned.
      const referenced = modelRefsIn(ir.models);
      const known = new Set(ir.models.map((m) => m.name));
      expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
      expect([...known].filter((name) => !['Thing', 'Gadget'].includes(name) && !referenced.has(name))).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('the field extractor emits the item models under the variant name', () => {
    const results: Model[] = [];
    extractInlineModelsFromProperties(
      { type: 'object', properties: { shape: { oneOf: [withRadius, cases[1]!.variant] } } },
      results,
      'Thing',
    );
    expect(results.map((m) => m.name)).toEqual([
      'ThingShape',
      'ThingShapeWithSide',
      'ThingShapeWithSideItem',
      'ThingShapeWithSideItemOrigin',
    ]);
    expect(fieldTypesByModel(results)['ThingShapeWithSideItem']).toEqual({
      x: num,
      origin: model('ThingShapeWithSideItemOrigin'),
    });
  });
});

describe("synthetic member names never collide with the variant's own properties", () => {
  const n: SchemaObject = { type: 'number' };
  const obj = (properties: Record<string, SchemaObject>): SchemaObject => ({ type: 'object', properties });
  const withRadius: SchemaObject = obj({ radius: n });
  const num = { kind: 'primitive', type: 'number' };
  const model = (name: string) => ({ kind: 'model', name });
  const array = (items: unknown) => ({ kind: 'array', items });

  type CollisionCase = {
    label: string;
    variant: SchemaObject;
    /** The non-object member's TypeRef, given the variant's name. */
    member: (v: string) => unknown;
    /** The variant model's own fields, given its name. */
    fields: (v: string) => Record<string, unknown>;
    /** Nested model name → its fields, given the variant's name. */
    nested: (v: string) => Record<string, Record<string, unknown>>;
    /** Inline enums expected in `ir.enums`, given the variant's name. */
    enums?: (v: string) => string[];
  };
  // The property's model keeps `<Variant>Item` / `<Variant>Value`; the
  // synthetic member steps aside to `<Variant>ArrayItem` / `<Variant>MemberValue`,
  // then `<Variant>ArrayItem2`, ... — both referenced, both extracted.
  const cases: CollisionCase[] = [
    {
      label: "a property named `item` (the reviewer's case)",
      variant: { type: ['object', 'array'], properties: { side: n, item: obj({ x: n }) }, items: obj({ y: n }) },
      member: (v) => array(model(`${v}ArrayItem`)),
      fields: (v) => ({ side: num, item: model(`${v}Item`) }),
      nested: (v) => ({ [`${v}Item`]: { x: num }, [`${v}ArrayItem`]: { y: num } }),
    },
    {
      label: 'properties named `item` and `array_item`',
      variant: {
        type: ['object', 'array'],
        properties: { side: n, item: obj({ x: n }), array_item: obj({ z: n }) },
        items: obj({ y: n }),
      },
      member: (v) => array(model(`${v}ArrayItem2`)),
      fields: (v) => ({ side: num, item: model(`${v}Item`), array_item: model(`${v}ArrayItem`) }),
      nested: (v) => ({ [`${v}Item`]: { x: num }, [`${v}ArrayItem`]: { z: num }, [`${v}ArrayItem2`]: { y: num } }),
    },
    {
      label: 'a plural property `items`, whose model name singularizes to `Item`',
      variant: { type: ['object', 'array'], properties: { side: n, items: obj({ x: n }) }, items: obj({ y: n }) },
      member: (v) => array(model(`${v}ArrayItem`)),
      fields: (v) => ({ side: num, items: model(`${v}Item`) }),
      nested: (v) => ({ [`${v}Item`]: { x: num }, [`${v}ArrayItem`]: { y: num } }),
    },
    {
      label: 'a property named `value` beside an inline enum member',
      variant: { type: ['object', 'string'], enum: ['a', 'b'], properties: { side: n, value: obj({ x: n }) } },
      member: (v) => ({ kind: 'enum', name: `${v}MemberValue`, values: ['a', 'b'] }),
      fields: (v) => ({ side: num, value: model(`${v}Value`) }),
      nested: (v) => ({ [`${v}Value`]: { x: num } }),
      enums: (v) => [`${v}MemberValue`],
    },
  ];

  it.each(cases)('$label, at field level and array-item level', async ({ variant, member, fields, nested, enums }) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const variants = [withRadius, variant];
      const ir = await parseTempSpec({
        openapi: '3.1.0',
        info: { title: 'member name collisions', version: '1' },
        paths: {},
        components: {
          schemas: {
            Thing: {
              type: 'object',
              properties: {
                shape: { oneOf: variants },
                markers: { type: 'array', items: { oneOf: variants } },
              },
            },
          },
        },
      });

      expect(warnSpy).not.toHaveBeenCalled();
      const types = fieldTypesByModel(ir.models);
      const second = (v: string) => ({ kind: 'union', variants: [model(v), member(v)] });
      expect(types['Thing']).toEqual({
        shape: {
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [model('ThingShape'), second('ThingShapeWithSide')],
        },
        markers: array({
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [model('ThingMarker'), second('ThingMarkerWithSide')],
        }),
      });
      for (const v of ['ThingShapeWithSide', 'ThingMarkerWithSide']) {
        expect(types[v]).toEqual(fields(v));
        for (const [name, modelFields] of Object.entries(nested(v))) {
          expect(types[name]).toEqual(modelFields);
        }
        for (const enumName of enums?.(v) ?? []) {
          expect(ir.enums.map((e) => e.name)).toContain(enumName);
        }
      }

      // Every reference resolves, and no inline model is left orphaned.
      const referenced = modelRefsIn(ir.models);
      const known = new Set(ir.models.map((m) => m.name));
      expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
      expect([...known].filter((name) => name !== 'Thing' && !referenced.has(name))).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('array items and map values step aside from a sibling that takes the singular name (#206)', () => {
  const str = { kind: 'primitive', type: 'string' };
  const bool = { kind: 'primitive', type: 'boolean' };
  const num = { kind: 'primitive', type: 'number' };
  const model = (name: string) => ({ kind: 'model', name });
  const layer: SchemaObject = { type: 'object', properties: { name: { type: 'string' } } };
  const layerItem: SchemaObject = {
    type: 'object',
    properties: { visible: { type: 'boolean' }, opacity: { type: 'number' } },
  };
  const layersArray: SchemaObject = { type: 'array', items: layerItem };
  const layersMap: SchemaObject = { type: 'object', additionalProperties: layerItem };
  const info = { title: 'siblings', version: '1' };

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  /** Every reference resolves and no inline model is left orphaned. */
  function expectConsistent(ir: Awaited<ReturnType<typeof parseSpec>>, roots: string[]): void {
    const referenced = modelRefsIn(ir.models);
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name))).toEqual([]);
  }

  it("the issue's repro: `layer` keeps DrawingLayer and the items of `layers` become DrawingLayersItem", async () => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {
        '/drawings': {
          get: {
            operationId: 'getDrawing',
            responses: {
              '200': {
                description: 'ok',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/Drawing' } } },
              },
            },
          },
        },
      },
      components: { schemas: { Drawing: { type: 'object', properties: { layer, layers: layersArray } } } },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      layer: model('DrawingLayer'),
      layers: { kind: 'array', items: model('DrawingLayersItem') },
    });
    expect(types['DrawingLayer']).toEqual({ name: str });
    expect(types['DrawingLayersItem']).toEqual({ visible: bool, opacity: num });
    expect(ir.models.map((m) => m.name).sort()).toEqual(['Drawing', 'DrawingLayer', 'DrawingLayersItem']);
    expect(ir.services.flatMap((s) => s.operations).map((o) => o.response)).toEqual([model('Drawing')]);
    expectConsistent(ir, ['Drawing']);
  });

  it('a map of inline objects beside the singular sibling becomes DrawingLayersValue', async () => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {},
      components: { schemas: { Drawing: { type: 'object', properties: { layer, layers: layersMap } } } },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      layer: model('DrawingLayer'),
      layers: { kind: 'map', valueType: model('DrawingLayersValue') },
    });
    expect(types['DrawingLayer']).toEqual({ name: str });
    expect(types['DrawingLayersValue']).toEqual({ visible: bool, opacity: num });
    expect(ir.models.map((m) => m.name).sort()).toEqual(['Drawing', 'DrawingLayer', 'DrawingLayersValue']);
    expectConsistent(ir, ['Drawing']);
  });

  it('applies to an inline request body parent', async () => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {
        '/drawings': {
          post: {
            operationId: 'createDrawing',
            requestBody: {
              content: {
                'application/json': { schema: { type: 'object', properties: { layer, layers: layersArray } } },
              },
            },
            responses: { '204': { description: 'ok' } },
          },
        },
      },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['CreateDrawingRequest']).toEqual({
      layer: model('CreateDrawingRequestLayer'),
      layers: { kind: 'array', items: model('CreateDrawingRequestLayersItem') },
    });
    expect(types['CreateDrawingRequestLayer']).toEqual({ name: str });
    expect(types['CreateDrawingRequestLayersItem']).toEqual({ visible: bool, opacity: num });
    expect(ir.models.map((m) => m.name).sort()).toEqual([
      'CreateDrawingRequest',
      'CreateDrawingRequestLayer',
      'CreateDrawingRequestLayersItem',
    ]);
    expectConsistent(ir, ['CreateDrawingRequest']);
  });

  it('applies under a nested inline parent', async () => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {},
      components: {
        schemas: {
          Drawing: {
            type: 'object',
            properties: { canvas: { type: 'object', properties: { layer, layers: layersArray } } },
          },
        },
      },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({ canvas: model('DrawingCanvas') });
    expect(types['DrawingCanvas']).toEqual({
      layer: model('DrawingCanvasLayer'),
      layers: { kind: 'array', items: model('DrawingCanvasLayersItem') },
    });
    expect(types['DrawingCanvasLayer']).toEqual({ name: str });
    expect(types['DrawingCanvasLayersItem']).toEqual({ visible: bool, opacity: num });
    expect(ir.models.map((m) => m.name).sort()).toEqual([
      'Drawing',
      'DrawingCanvas',
      'DrawingCanvasLayer',
      'DrawingCanvasLayersItem',
    ]);
    expectConsistent(ir, ['Drawing']);
  });

  it('keeps the singular name when no sibling takes it', async () => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {},
      components: {
        schemas: {
          Drawing: {
            type: 'object',
            properties: { title: { type: 'string' }, layers: layersArray, markers: layersMap },
          },
        },
      },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      title: str,
      layers: { kind: 'array', items: model('DrawingLayer') },
      markers: { kind: 'map', valueType: model('DrawingMarker') },
    });
    expect(ir.models.map((m) => m.name).sort()).toEqual(['Drawing', 'DrawingLayer', 'DrawingMarker']);
    expectConsistent(ir, ['Drawing']);
  });

  it('an inline enum sibling takes the name too, and document order does not matter', async () => {
    // `layers` is declared before `layer`, and `layer` is an enum: the enum
    // mints `DrawingLayer`, so the items still step aside.
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {},
      components: {
        schemas: {
          Drawing: {
            type: 'object',
            properties: { layers: layersArray, layer: { type: 'string', enum: ['base', 'overlay'] } },
          },
        },
      },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      layers: { kind: 'array', items: model('DrawingLayersItem') },
      layer: { kind: 'enum', name: 'DrawingLayer', values: ['base', 'overlay'] },
    });
    expect(ir.models.map((m) => m.name).sort()).toEqual(['Drawing', 'DrawingLayersItem']);
    expect(ir.enums.map((e) => e.name)).toContain('DrawingLayer');
    expectConsistent(ir, ['Drawing']);
  });
});

describe('singular siblings: only name-minting siblings count, and identical shapes share (#206)', () => {
  const str = { kind: 'primitive', type: 'string' };
  const bool = { kind: 'primitive', type: 'boolean' };
  const num = { kind: 'primitive', type: 'number' };
  const model = (name: string) => ({ kind: 'model', name });
  const shape: SchemaObject = {
    type: 'object',
    properties: { visible: { type: 'boolean' }, opacity: { type: 'number' } },
    required: ['visible'],
  };
  const info = { title: 'sharing', version: '1' };

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  function expectConsistent(ir: Awaited<ReturnType<typeof parseSpec>>, roots: string[]): void {
    const referenced = modelRefsIn(ir.models);
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name))).toEqual([]);
  }

  it('shares one model when the singular sibling is an inline object of the identical shape', async () => {
    // Same shape, different wording and nullability on the sibling — the
    // WorkOS `connected_account` / `connected_accounts` pair.
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {},
      components: {
        schemas: {
          Drawing: {
            type: 'object',
            properties: {
              layer: { ...shape, type: ['object', 'null'], description: 'The active layer', title: 'Layer' },
              layers: { type: 'array', items: { ...shape, description: 'Every layer' } },
            },
          },
        },
      },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      layer: { kind: 'nullable', inner: model('DrawingLayer') },
      layers: { kind: 'array', items: model('DrawingLayer') },
    });
    expect(types['DrawingLayer']).toEqual({ visible: bool, opacity: num });
    expect(ir.models.map((m) => m.name).sort()).toEqual(['Drawing', 'DrawingLayer']);
    expectConsistent(ir, ['Drawing']);
  });

  it('splits into DrawingLayer and DrawingLayersItem once one property differs', async () => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {},
      components: {
        schemas: {
          Drawing: {
            type: 'object',
            properties: {
              layer: shape,
              layers: {
                type: 'array',
                items: { ...shape, properties: { ...shape.properties, blend: { type: 'string' } } },
              },
            },
          },
        },
      },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      layer: model('DrawingLayer'),
      layers: { kind: 'array', items: model('DrawingLayersItem') },
    });
    expect(types['DrawingLayer']).toEqual({ visible: bool, opacity: num });
    expect(types['DrawingLayersItem']).toEqual({ visible: bool, opacity: num, blend: str });
    expect(ir.models.map((m) => m.name).sort()).toEqual(['Drawing', 'DrawingLayer', 'DrawingLayersItem']);
    expectConsistent(ir, ['Drawing']);
  });

  it('a primitive sibling claims nothing, so the items keep the singular name', async () => {
    // The WorkOS `DirectoryUser.email` / `emails` pair.
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {},
      components: {
        schemas: {
          User: {
            type: 'object',
            properties: {
              email: { type: ['string', 'null'] },
              emails: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { primary: { type: 'boolean' }, type: { type: 'string' }, value: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['User']).toEqual({
      email: { kind: 'nullable', inner: str },
      emails: { kind: 'array', items: model('UserEmail') },
    });
    expect(types['UserEmail']).toEqual({ primary: bool, type: str, value: str });
    expect(ir.models.map((m) => m.name).sort()).toEqual(['User', 'UserEmail']);
    expectConsistent(ir, ['User']);
  });
});

describe('shape sharing keeps property names, and element fallbacks avoid sibling claims (#206 follow-up)', () => {
  const str = { kind: 'primitive', type: 'string' };
  const int = { kind: 'primitive', type: 'integer' };
  const num = { kind: 'primitive', type: 'number' };
  const bool = { kind: 'primitive', type: 'boolean' };
  const model = (name: string) => ({ kind: 'model', name });
  const obj = (properties: Record<string, SchemaObject>, extra: Partial<SchemaObject> = {}): SchemaObject => ({
    type: 'object',
    properties,
    ...extra,
  });
  const info = { title: 'round 8', version: '1' };

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  function expectConsistent(ir: Awaited<ReturnType<typeof parseSpec>>, roots: string[]): void {
    const referenced = modelRefsIn(ir.models);
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name))).toEqual([]);
  }

  it('does not share when a property named `description` differs in type', async () => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {},
      components: {
        schemas: {
          Drawing: obj({
            layer: obj({ description: { type: 'string' } }),
            layers: { type: 'array', items: obj({ description: { type: 'integer' } }) },
          }),
        },
      },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      layer: model('DrawingLayer'),
      layers: { kind: 'array', items: model('DrawingLayersItem') },
    });
    expect(types['DrawingLayer']).toEqual({ description: str });
    expect(types['DrawingLayersItem']).toEqual({ description: int });
    expect(ir.models.map((m) => m.name).sort()).toEqual(['Drawing', 'DrawingLayer', 'DrawingLayersItem']);
    expectConsistent(ir, ['Drawing']);
  });

  it('keeps a property named `title` apart from the `title` keyword', async () => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {},
      components: {
        schemas: {
          // A `title` property of differing type: split, whatever the keywords say.
          Drawing: obj({
            layer: obj({ title: { type: 'string' } }, { title: 'Layer', description: 'The layer' }),
            layers: { type: 'array', items: obj({ title: { type: 'number' } }, { title: 'Layer' }) },
          }),
          // Same `title` property, different documentation keywords: still shared.
          Canvas: obj({
            layer: obj({ title: { type: 'string' } }, { title: 'Layer', description: 'Primary' }),
            layers: { type: 'array', items: obj({ title: { type: 'string' } }, { description: 'All of them' }) },
          }),
        },
      },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      layer: model('DrawingLayer'),
      layers: { kind: 'array', items: model('DrawingLayersItem') },
    });
    expect(types['DrawingLayer']).toEqual({ title: str });
    expect(types['DrawingLayersItem']).toEqual({ title: num });
    expect(types['Canvas']).toEqual({
      layer: model('CanvasLayer'),
      layers: { kind: 'array', items: model('CanvasLayer') },
    });
    expect(types['CanvasLayer']).toEqual({ title: str });
    expect(ir.models.map((m) => m.name).sort()).toEqual([
      'Canvas',
      'CanvasLayer',
      'Drawing',
      'DrawingLayer',
      'DrawingLayersItem',
    ]);
    expectConsistent(ir, ['Drawing', 'Canvas']);
  });

  it('the array fallback steps past a sibling that already claims `<Field>Item`', async () => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {},
      components: {
        schemas: {
          Drawing: obj({
            layer: obj({ name: { type: 'string' } }),
            layers: { type: 'array', items: obj({ visible: { type: 'boolean' } }) },
            layers_item: obj({ opacity: { type: 'number' } }),
          }),
        },
      },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      layer: model('DrawingLayer'),
      layers: { kind: 'array', items: model('DrawingLayersArrayItem') },
      layers_item: model('DrawingLayersItem'),
    });
    expect(types['DrawingLayer']).toEqual({ name: str });
    expect(types['DrawingLayersItem']).toEqual({ opacity: num });
    expect(types['DrawingLayersArrayItem']).toEqual({ visible: bool });
    expect(ir.models.map((m) => m.name).sort()).toEqual([
      'Drawing',
      'DrawingLayer',
      'DrawingLayersArrayItem',
      'DrawingLayersItem',
    ]);
    expectConsistent(ir, ['Drawing']);
  });

  it('the map fallback steps past a sibling that already claims `<Field>Value`', async () => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {},
      components: {
        schemas: {
          Drawing: obj({
            layer: obj({ name: { type: 'string' } }),
            layers: { type: 'object', additionalProperties: obj({ visible: { type: 'boolean' } }) },
            layers_value: obj({ opacity: { type: 'number' } }),
          }),
        },
      },
    });

    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      layer: model('DrawingLayer'),
      layers: { kind: 'map', valueType: model('DrawingLayersMemberValue') },
      layers_value: model('DrawingLayersValue'),
    });
    expect(types['DrawingLayer']).toEqual({ name: str });
    expect(types['DrawingLayersValue']).toEqual({ opacity: num });
    expect(types['DrawingLayersMemberValue']).toEqual({ visible: bool });
    expect(ir.models.map((m) => m.name).sort()).toEqual([
      'Drawing',
      'DrawingLayer',
      'DrawingLayersMemberValue',
      'DrawingLayersValue',
    ]);
    expectConsistent(ir, ['Drawing']);
  });
});

describe('inline response objects materialize every variant, item and value model', () => {
  const str = { kind: 'primitive', type: 'string' };
  const num = { kind: 'primitive', type: 'number' };
  const model = (name: string) => ({ kind: 'model', name });
  const circle: SchemaObject = {
    type: 'object',
    properties: { kind: { type: 'string', const: 'circle' }, radius: { type: 'number' } },
  };
  const square: SchemaObject = {
    type: 'object',
    properties: { kind: { type: 'string', const: 'square' }, side: { type: 'number' } },
  };
  const byRadius: SchemaObject = { type: 'object', properties: { radius: { type: 'number' } } };
  const bySide: SchemaObject = { type: 'object', properties: { side: { type: 'number' } } };
  const point: SchemaObject = { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } };
  // `id` keeps a single-field response from being read as a resource wrapper.
  const id: SchemaObject = { type: 'string' };
  const info = { title: 'responses', version: '1' };

  /** Every `{ kind: 'model', name }` anywhere inside a value. */
  function modelRefsAnywhere(value: unknown, out = new Set<string>()): Set<string> {
    if (Array.isArray(value)) value.forEach((v) => modelRefsAnywhere(v, out));
    else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (record['kind'] === 'model' && typeof record['name'] === 'string') out.add(record['name']);
      for (const v of Object.values(record)) modelRefsAnywhere(v, out);
    }
    return out;
  }

  type ResponseCase = {
    label: string;
    properties: Record<string, SchemaObject>;
    /** The fields the inline model gets, given its name. */
    fields: (base: string) => Record<string, unknown>;
    /** The nested models those fields reference, given the inline model's name. */
    models: (base: string) => string[];
  };
  const cases: ResponseCase[] = [
    {
      label: 'a oneOf of two plain objects',
      properties: { id, shape: { oneOf: [byRadius, bySide] } },
      fields: (b) => ({
        id: str,
        shape: { kind: 'union', compositionKind: 'oneOf', variants: [model(`${b}Shape`), model(`${b}ShapeWithSide`)] },
      }),
      models: (b) => [`${b}Shape`, `${b}ShapeWithSide`],
    },
    {
      label: 'a const-discriminated oneOf',
      properties: { id, shape: { oneOf: [circle, square] } },
      fields: (b) => ({
        id: str,
        shape: {
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [model(`${b}Shape`), model(`Square${b}Shape`)],
          discriminator: { property: 'kind', mapping: { circle: `${b}Shape`, square: `Square${b}Shape` } },
        },
      }),
      models: (b) => [`${b}Shape`, `Square${b}Shape`],
    },
    {
      label: 'a nullable second variant',
      properties: { id, shape: { oneOf: [byRadius, { ...bySide, type: ['object', 'null'] }] } },
      fields: (b) => ({
        id: str,
        shape: {
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [model(`${b}Shape`), { kind: 'nullable', inner: model(`${b}ShapeWithSide`) }],
        },
      }),
      models: (b) => [`${b}Shape`, `${b}ShapeWithSide`],
    },
    {
      label: 'an array whose items are a oneOf',
      properties: { id, markers: { type: 'array', items: { oneOf: [byRadius, bySide] } } },
      fields: (b) => ({
        id: str,
        markers: {
          kind: 'array',
          items: {
            kind: 'union',
            compositionKind: 'oneOf',
            variants: [model(`${b}Marker`), model(`${b}MarkerWithSide`)],
          },
        },
      }),
      models: (b) => [`${b}Marker`, `${b}MarkerWithSide`],
    },
    {
      label: 'a map with inline object values',
      properties: { id, layers: { type: 'object', additionalProperties: point } },
      fields: (b) => ({ id: str, layers: { kind: 'map', valueType: model(`${b}Layer`) } }),
      models: (b) => [`${b}Layer`],
    },
  ];

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  /** Every model ref in the operation and in every model resolves; every model is referenced. */
  function expectConsistent(ir: Awaited<ReturnType<typeof parseSpec>>): void {
    const referenced = modelRefsAnywhere(ir.services.flatMap((s) => s.operations));
    for (const m of ir.models) modelRefsAnywhere(m.fields, referenced);
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !referenced.has(name))).toEqual([]);
  }

  const operation = (schema: Record<string, unknown>, parameters?: unknown[]) => ({
    openapi: '3.1.0',
    info,
    paths: {
      '/things': {
        get: {
          operationId: 'listThings',
          ...(parameters && { parameters }),
          responses: { '200': { description: 'ok', content: { 'application/json': { schema } } } },
        },
      },
    },
  });

  it.each(cases)('$label, as a direct inline response', async ({ properties, fields, models }) => {
    const ir = await parseWithoutWarnings(operation({ type: 'object', properties }));
    const op = ir.services.flatMap((s) => s.operations)[0]!;
    expect(op.response).toEqual(model('ListThingsResponse'));
    const types = fieldTypesByModel(ir.models);
    expect(types['ListThingsResponse']).toEqual(fields('ListThingsResponse'));
    expect(ir.models.map((m) => m.name).sort()).toEqual(['ListThingsResponse', ...models('ListThingsResponse')].sort());
    expectConsistent(ir);
  });

  it.each(cases)('$label, on the items of a list envelope', async ({ properties, fields, models }) => {
    const ir = await parseWithoutWarnings(
      operation(
        {
          type: 'object',
          properties: {
            object: { type: 'string', const: 'list' },
            data: { type: 'array', items: { type: 'object', properties } },
            list_metadata: { type: 'object', properties: { before: { type: 'string' }, after: { type: 'string' } } },
          },
        },
        afterParam,
      ),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['ListThingsItem']).toEqual(fields('ListThingsItem'));
    const names = new Set(ir.models.map((m) => m.name));
    for (const nested of models('ListThingsItem')) expect(names.has(nested)).toBe(true);
    expectConsistent(ir);
  });

  it('shows the const-discriminated second variant with its own fields', async () => {
    const ir = await parseWithoutWarnings(operation({ type: 'object', properties: cases[1]!.properties }));
    const types = fieldTypesByModel(ir.models);
    expect(types['ListThingsResponseShape']).toEqual({ kind: { kind: 'literal', value: 'circle' }, radius: num });
    expect(types['SquareListThingsResponseShape']).toEqual({ kind: { kind: 'literal', value: 'square' }, side: num });
  });
});

describe('a field augmenting a $ref component via allOf gets its model in every context', () => {
  const str = { kind: 'primitive', type: 'string' };
  const num = { kind: 'primitive', type: 'number' };
  const model = (name: string) => ({ kind: 'model', name });
  const components: Record<string, SchemaObject> = {
    Base: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' }, meta: { type: 'object', properties: { tag: { type: 'string' } } } },
    },
    Other: { type: 'object', properties: { note: { type: 'string' } } },
  };
  const augmented: SchemaObject = {
    allOf: [{ $ref: '#/components/schemas/Base' }, { properties: { extra: { type: 'string' } } }],
  };
  const id: SchemaObject = { type: 'string' };
  const info = { title: 'augmentation', version: '1' };

  /** Every `{ kind: 'model', name }` anywhere inside a value. */
  function modelRefsAnywhere(value: unknown, out = new Set<string>()): Set<string> {
    if (Array.isArray(value)) value.forEach((v) => modelRefsAnywhere(v, out));
    else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (record['kind'] === 'model' && typeof record['name'] === 'string') out.add(record['name']);
      for (const v of Object.values(record)) modelRefsAnywhere(v, out);
    }
    return out;
  }

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  /** Every ref resolves; every model other than a component is referenced. */
  function expectConsistent(ir: Awaited<ReturnType<typeof parseSpec>>, roots: string[]): void {
    const referenced = modelRefsAnywhere(ir.services.flatMap((s) => s.operations));
    for (const m of ir.models) modelRefsAnywhere(m.fields, referenced);
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name))).toEqual([]);
  }

  /**
   * The merged augmentation model: the component's fields first, typed as
   * the component types them (`meta` stays `BaseMeta`, no copy under the
   * merged model's name), then the inline ones.
   */
  const mergedFields = (_detail: string) => ({ id: str, meta: model('BaseMeta'), extra: str });

  const withComponents = (schemas: Record<string, SchemaObject>) => ({
    openapi: '3.1.0',
    info,
    paths: {},
    components: { schemas: { ...components, ...schemas } },
  });
  const operation = (operationId: string, body: SchemaObject | null, response: SchemaObject) => ({
    openapi: '3.1.0',
    info,
    paths: {
      '/things': {
        post: {
          operationId,
          ...(body ? { requestBody: { content: { 'application/json': { schema: body } } } } : {}),
          responses: { '200': { description: 'ok', content: { 'application/json': { schema: response } } } },
        },
      },
    },
    components: { schemas: components },
  });

  it('on a component schema field', async () => {
    const ir = await parseWithoutWarnings(
      withComponents({ Thing: { type: 'object', properties: { id, detail: augmented } } }),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['Thing']).toEqual({ id: str, detail: model('ThingDetail') });
    expect(types['ThingDetail']).toEqual(mergedFields('ThingDetail'));
    expect(types['BaseMeta']).toEqual({ tag: str });
    expect(types['ThingDetailMeta']).toBeUndefined();
    expect(ir.models.find((m) => m.name === 'ThingDetail')?.fields.find((f) => f.name === 'id')?.required).toBe(true);
    expectConsistent(ir, ['Base', 'Other', 'Thing']);
  });

  it('on an inline request-body field', async () => {
    const ir = await parseWithoutWarnings(
      operation(
        'createThing',
        { type: 'object', properties: { id, detail: augmented } },
        { type: 'object', properties: { ok: { type: 'boolean' } } },
      ),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['CreateThingRequest']).toEqual({ id: str, detail: model('CreateThingRequestDetail') });
    expect(types['CreateThingRequestDetail']).toEqual(mergedFields('CreateThingRequestDetail'));
    expectConsistent(ir, ['Base', 'Other']);
  });

  it('on an inline response field, and two levels down (the reported case)', async () => {
    const ir = await parseWithoutWarnings(
      operation('getDrawing', null, {
        type: 'object',
        properties: {
          id,
          detail: augmented,
          canvas: { type: 'object', properties: { name: { type: 'string' }, detail: augmented } },
        },
      }),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['GetDrawingResponse']).toEqual({
      id: str,
      detail: model('GetDrawingResponseDetail'),
      canvas: model('GetDrawingResponseCanvas'),
    });
    expect(types['GetDrawingResponseDetail']).toEqual(mergedFields('GetDrawingResponseDetail'));
    expect(types['GetDrawingResponseCanvas']).toEqual({ name: str, detail: model('GetDrawingResponseCanvasDetail') });
    expect(types['GetDrawingResponseCanvasDetail']).toEqual(mergedFields('GetDrawingResponseCanvasDetail'));
    expectConsistent(ir, ['Base', 'Other']);
  });

  it('stays a plain reference when the allOf holds only $refs', async () => {
    const ir = await parseWithoutWarnings(
      withComponents({
        Thing: {
          type: 'object',
          properties: {
            id,
            one: { allOf: [{ $ref: '#/components/schemas/Base' }] },
            two: { allOf: [{ $ref: '#/components/schemas/Base' }, { $ref: '#/components/schemas/Other' }] },
          },
        },
      }),
    );
    const types = fieldTypesByModel(ir.models);
    // A second `$ref` adds to the first, so `two` is the merge of both
    // components (workos/oagen#359 review: it was `Base`, `Other`'s fields
    // gone); a lone `$ref` stays the reference.
    expect(types['Thing']).toEqual({ id: str, one: model('Base'), two: model('ThingTwo') });
    expect(types['ThingTwo']).toEqual({ id: str, meta: model('BaseMeta'), note: str });
    expect(ir.models.map((m) => m.name).sort()).toEqual(['Base', 'BaseMeta', 'Other', 'Thing', 'ThingTwo']);
    expectConsistent(ir, ['Base', 'Other', 'Thing']);
  });

  it('inside an array item and inside a oneOf variant', async () => {
    const ir = await parseWithoutWarnings(
      withComponents({
        Thing: {
          type: 'object',
          properties: {
            id,
            items: { type: 'array', items: { type: 'object', properties: { detail: augmented } } },
            shape: {
              oneOf: [
                { type: 'object', properties: { detail: augmented } },
                { type: 'object', properties: { side: { type: 'number' } } },
              ],
            },
          },
        },
      }),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['ThingItem']).toEqual({ detail: model('ThingItemDetail') });
    expect(types['ThingItemDetail']).toEqual(mergedFields('ThingItemDetail'));
    expect(types['ThingShape']).toEqual({ detail: model('ThingShapeDetail') });
    expect(types['ThingShapeDetail']).toEqual(mergedFields('ThingShapeDetail'));
    expect(types['ThingShapeWithSide']).toEqual({ side: num });
    expectConsistent(ir, ['Base', 'Other', 'Thing']);
  });
});

describe('a component that extends itself through a field stays finite', () => {
  const str = { kind: 'primitive', type: 'string' };
  const model = (name: string) => ({ kind: 'model', name });
  const info = { title: 'cycles', version: '1' };
  const withComponents = (schemas: Record<string, SchemaObject>) => ({
    openapi: '3.1.0',
    info,
    paths: {},
    components: { schemas },
  });

  /** Every `{ kind: 'model', name }` anywhere inside a value. */
  function modelRefsAnywhere(value: unknown, out = new Set<string>()): Set<string> {
    if (Array.isArray(value)) value.forEach((v) => modelRefsAnywhere(v, out));
    else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (record['kind'] === 'model' && typeof record['name'] === 'string') out.add(record['name']);
      for (const v of Object.values(record)) modelRefsAnywhere(v, out);
    }
    return out;
  }

  function expectConsistent(ir: Awaited<ReturnType<typeof parseSpec>>, roots: string[]): void {
    const referenced = modelRefsAnywhere(ir.services.flatMap((s) => s.operations));
    for (const m of ir.models) modelRefsAnywhere(m.fields, referenced);
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name))).toEqual([]);
  }

  it('the reported self-reference: Base.child extends Base, terminates, inherits, and points back at BaseChild', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(
        withComponents({
          Base: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              meta: { type: 'object', properties: { tag: { type: 'string' } } },
              child: { allOf: [{ $ref: '#/components/schemas/Base' }, { properties: { extra: { type: 'string' } } }] },
            },
          },
        }),
      );
      expect(warnSpy).not.toHaveBeenCalled();
      const types = fieldTypesByModel(ir.models);
      expect(types['Base']).toEqual({ id: str, meta: model('BaseMeta'), child: model('BaseChild') });
      expect(types['BaseChild']).toEqual({ id: str, meta: model('BaseMeta'), child: model('BaseChild'), extra: str });
      expect(types['BaseMeta']).toEqual({ tag: str });
      expect(ir.models.map((m) => m.name).sort()).toEqual(['Base', 'BaseChild', 'BaseMeta']);
      expectConsistent(ir, ['Base']);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a two-component cycle: A.child extends B and B.child extends A', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(
        withComponents({
          A: {
            type: 'object',
            properties: {
              a: { type: 'string' },
              child: { allOf: [{ $ref: '#/components/schemas/B' }, { properties: { x: { type: 'string' } } }] },
            },
          },
          B: {
            type: 'object',
            properties: {
              b: { type: 'string' },
              child: { allOf: [{ $ref: '#/components/schemas/A' }, { properties: { y: { type: 'string' } } }] },
            },
          },
        }),
      );
      expect(warnSpy).not.toHaveBeenCalled();
      const types = fieldTypesByModel(ir.models);
      expect(types['A']).toEqual({ a: str, child: model('AChild') });
      expect(types['AChild']).toEqual({ b: str, child: model('BChild'), x: str });
      expect(types['B']).toEqual({ b: str, child: model('BChild') });
      expect(types['BChild']).toEqual({ a: str, child: model('AChild'), y: str });
      expect(ir.models.map((m) => m.name).sort()).toEqual(['A', 'AChild', 'B', 'BChild']);
      expectConsistent(ir, ['A', 'B']);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('reusing a component in nested augmentations is not a cycle: every level inherits the full field list', async () => {
    // Greptile's case: `Thing.detail` extends `Base` and adds `again`, which
    // extends `Base` too. The inner model keeps `id` and its `required` flag.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(
        withComponents({
          Base: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
          Thing: {
            type: 'object',
            properties: {
              detail: {
                allOf: [
                  { $ref: '#/components/schemas/Base' },
                  {
                    properties: {
                      again: {
                        allOf: [{ $ref: '#/components/schemas/Base' }, { properties: { z: { type: 'string' } } }],
                      },
                    },
                  },
                ],
              },
            },
          },
        }),
      );
      expect(warnSpy).not.toHaveBeenCalled();
      const types = fieldTypesByModel(ir.models);
      expect(types['ThingDetail']).toEqual({ id: str, again: model('ThingDetailAgain') });
      expect(types['ThingDetailAgain']).toEqual({ id: str, z: str });
      for (const name of ['ThingDetail', 'ThingDetailAgain']) {
        const idField = ir.models.find((m) => m.name === name)?.fields.find((f) => f.name === 'id');
        expect(idField?.required).toBe(true);
      }
      expect(ir.models.map((m) => m.name).sort()).toEqual(['Base', 'Thing', 'ThingDetail', 'ThingDetailAgain']);
      expectConsistent(ir, ['Base', 'Thing']);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a component extending itself twice over still terminates, with no warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(
        withComponents({
          A: {
            type: 'object',
            properties: {
              a: { type: 'string' },
              child: {
                allOf: [
                  { $ref: '#/components/schemas/A' },
                  {
                    properties: {
                      again: {
                        allOf: [{ $ref: '#/components/schemas/A' }, { properties: { z: { type: 'string' } } }],
                      },
                    },
                  },
                ],
              },
            },
          },
        }),
      );
      expect(warnSpy).not.toHaveBeenCalled();
      const types = fieldTypesByModel(ir.models);
      expect(types['AChild']).toEqual({ a: str, child: model('AChild'), again: model('AChildAgain') });
      expect(types['AChildAgain']).toEqual({ a: str, child: model('AChild'), z: str });
      expect(ir.models.map((m) => m.name).sort()).toEqual(['A', 'AChild', 'AChildAgain']);
      expectConsistent(ir, ['A']);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a deliberately deep document (70 nested arrays of inline objects) parses with every reference resolved', async () => {
    let items: SchemaObject = { type: 'object', properties: { leaf: { type: 'string' } } };
    let expected: unknown = model('CreateThingRequestLevel');
    for (let depth = 0; depth < 70; depth++) {
      items = { type: 'array', items };
      expected = { kind: 'array', items: expected };
    }
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec({
        openapi: '3.1.0',
        info,
        paths: {
          '/things': {
            post: {
              operationId: 'createThing',
              requestBody: {
                content: { 'application/json': { schema: { type: 'object', properties: { level: items } } } },
              },
              responses: { '204': { description: 'ok' } },
            },
          },
        },
      });
      expect(warnSpy).not.toHaveBeenCalled();
      const types = fieldTypesByModel(ir.models);
      expect(types['CreateThingRequest']).toEqual({ level: expected });
      expect(types['CreateThingRequestLevel']).toEqual({ leaf: str });
      expect(ir.models.map((m) => m.name).sort()).toEqual(['CreateThingRequest', 'CreateThingRequestLevel']);
      expectConsistent(ir, []);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('undiscriminated inline variants are named from their content', () => {
  const num = { kind: 'primitive', type: 'number' };
  const str = { kind: 'primitive', type: 'string' };
  const int = { kind: 'primitive', type: 'integer' };
  const model = (name: string) => ({ kind: 'model', name });
  const nullable = (inner: unknown) => ({ kind: 'nullable', inner });
  const union = (variants: unknown[], compositionKind: 'oneOf' | 'anyOf' = 'oneOf') => ({
    kind: 'union',
    compositionKind,
    variants,
  });
  const n: SchemaObject = { type: 'number' };
  const obj = (properties: Record<string, SchemaObject>, extra: SchemaObject = {}): SchemaObject => ({
    type: 'object',
    properties,
    ...extra,
  });
  const center = obj({ x: n, y: n });
  const point = { x: num, y: num };
  const byRadius = obj({ radius: n });
  const bySide = obj({ side: n });
  const byPoints = obj({ points: { type: 'integer' } });
  const circle = obj({ radius: n, center }, { title: 'Circle' });
  const square = obj({ side: n, center }, { title: 'Square' });

  /** Every model name referenced from any model field or any operation's body, response or error. */
  function referencedEverywhere(ir: Awaited<ReturnType<typeof parseSpec>>): Set<string> {
    const names = new Set<string>();
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if (record['kind'] === 'model' && typeof record['name'] === 'string') names.add(record['name']);
        Object.values(record).forEach(visit);
      }
    };
    for (const m of ir.models) visit(m.fields);
    for (const op of ir.services.flatMap((s) => s.operations)) {
      visit([op.requestBody, op.response, op.pagination?.envelopeFields, op.errors]);
    }
    return names;
  }

  /** Every reference resolves to a model, and every model other than `roots` is referenced. */
  function expectConsistent(ir: Awaited<ReturnType<typeof parseSpec>>, roots: string[]): void {
    const referenced = referencedEverywhere(ir);
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name))).toEqual([]);
  }

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  /** One union in four contexts: a component field, the items of a component array, an inline request-body field and an inline response field. */
  const inFourContexts = (field: SchemaObject) => ({
    openapi: '3.1.0',
    info: { title: 'variant names', version: '1' },
    paths: {
      '/drawings': {
        post: {
          operationId: 'createDrawing',
          requestBody: { content: { 'application/json': { schema: obj({ shape: field }) } } },
          responses: { '204': { description: 'ok' } },
        },
        get: {
          operationId: 'listDrawings',
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: obj({ id: { type: 'string' }, shape: field }) } },
            },
          },
        },
      },
    },
    components: { schemas: { Drawing: obj({ shape: field, markers: { type: 'array', items: field } }) } },
  });

  type Case = {
    label: string;
    field: SchemaObject;
    /** The field's TypeRef, given the union's base name. */
    type: (base: string) => unknown;
    /** The variant models and everything nested under them (name → fields), given the base name. */
    models: (base: string) => Record<string, Record<string, unknown>>;
  };
  const titled = (b: string) => ({
    [`Circle${b}`]: { radius: num, center: model(`Circle${b}Center`) },
    [`Circle${b}Center`]: point,
    [`Square${b}`]: { side: num, center: model(`Square${b}Center`) },
    [`Square${b}Center`]: point,
  });
  const radiusAndSide = (b: string) => ({ [b]: { radius: num }, [`${b}WithSide`]: { side: num } });
  const cases: Case[] = [
    {
      label: 'every variant titled: variant 0 takes its title too, and nested objects follow the variant',
      field: { oneOf: [circle, square] },
      type: (b) => union([model(`Circle${b}`), model(`Square${b}`)]),
      models: titled,
    },
    {
      label: 'no title: the distinguishing property',
      field: { oneOf: [byRadius, bySide] },
      type: (b) => union([model(b), model(`${b}WithSide`)]),
      models: radiusAndSide,
    },
    {
      label: 'anyOf too',
      field: { anyOf: [byRadius, bySide] },
      type: (b) => union([model(b), model(`${b}WithSide`)], 'anyOf'),
      models: radiusAndSide,
    },
    {
      label: 'a title on a later variant only; variant 0 stays bare',
      field: { oneOf: [byRadius, { ...bySide, title: 'Square' }] },
      type: (b) => union([model(b), model(`Square${b}`)]),
      models: (b) => ({ [b]: { radius: num }, [`Square${b}`]: { side: num } }),
    },
    {
      label: "a title equal to an earlier variant's: the second falls through to its distinguishing property",
      field: { oneOf: [byRadius, { ...bySide, title: 'Square' }, { ...byPoints, title: 'Square' }] },
      type: (b) => union([model(b), model(`Square${b}`), model(`${b}WithPoints`)]),
      models: (b) => ({ [b]: { radius: num }, [`Square${b}`]: { side: num }, [`${b}WithPoints`]: { points: int } }),
    },
    {
      label: 'identical property sets: the counter remains',
      field: { oneOf: [byRadius, obj({ radius: { type: 'string' } })] },
      type: (b) => union([model(b), model(`${b}2`)]),
      models: (b) => ({ [b]: { radius: num }, [`${b}2`]: { radius: str } }),
    },
    {
      label: "a property set that adds nothing to another variant's: the counter remains",
      field: { oneOf: [obj({ radius: n, side: n }), bySide] },
      type: (b) => union([model(b), model(`${b}2`)]),
      models: (b) => ({ [b]: { radius: num, side: num }, [`${b}2`]: { side: num } }),
    },
    {
      label: "the first distinguishing property in the variant's own order, skipping shared ones",
      field: { oneOf: [obj({ shared: n, radius: n }), obj({ shared: n, side: n, extra: n })] },
      type: (b) => union([model(b), model(`${b}WithSide`)]),
      models: (b) => ({
        [b]: { shared: num, radius: num },
        [`${b}WithSide`]: { shared: num, side: num, extra: num },
      }),
    },
    {
      label: 'a nullable titled variant keeps its wrapper',
      field: { oneOf: [circle, { ...square, type: ['object', 'null'] }] },
      type: (b) => union([model(`Circle${b}`), nullable(model(`Square${b}`))]),
      models: titled,
    },
    {
      label: 'a nullable untitled variant keeps its wrapper',
      field: { oneOf: [byRadius, { ...bySide, type: ['object', 'null'] }] },
      type: (b) => union([model(b), nullable(model(`${b}WithSide`))]),
      models: radiusAndSide,
    },
    {
      label: 'a multi-type variant keeps its other type',
      field: { oneOf: [byRadius, { ...bySide, type: ['object', 'string'] }] },
      type: (b) => union([model(b), { kind: 'union', variants: [model(`${b}WithSide`), str] }]),
      models: radiusAndSide,
    },
  ];

  it.each(cases)(
    '$label — on a component field, array items, a request body and an inline response',
    async ({ field, type, models }) => {
      const ir = await parseWithoutWarnings(inFourContexts(field));
      const types = fieldTypesByModel(ir.models);
      expect(types['Drawing']!['shape']).toEqual(type('DrawingShape'));
      expect(types['Drawing']!['markers']).toEqual({ kind: 'array', items: type('DrawingMarker') });
      expect(types['CreateDrawingRequest']!['shape']).toEqual(type('CreateDrawingRequestShape'));
      expect(types['ListDrawingsResponse']!['shape']).toEqual(type('ListDrawingsResponseShape'));
      const expected = {
        ...models('DrawingShape'),
        ...models('DrawingMarker'),
        ...models('CreateDrawingRequestShape'),
        ...models('ListDrawingsResponseShape'),
      };
      for (const [name, fields] of Object.entries(expected)) expect(types[name], name).toEqual(fields);
      expect(ir.models.map((m) => m.name).sort()).toEqual(
        ['Drawing', 'CreateDrawingRequest', 'ListDrawingsResponse', ...Object.keys(expected)].sort(),
      );
      expectConsistent(ir, ['Drawing']);
    },
  );

  it('a title that PascalCases to the base, or to a prefix of it, is not doubled and falls through', () => {
    for (const title of ['Drawing shape', 'drawing_shape', 'Drawing']) {
      const field: SchemaObject = { oneOf: [byRadius, { ...bySide, title }] };
      expect(schemaToTypeRef(field, 'shape', 'Drawing')).toEqual(
        union([model('DrawingShape'), model('DrawingShapeWithSide')]),
      );
      const results: Model[] = [];
      extractInlineModelsFromProperties({ type: 'object', properties: { shape: field } }, results, 'Drawing');
      expect(results.map((m) => m.name)).toEqual(['DrawingShape', 'DrawingShapeWithSide']);
    }
    // Variant 0 of an all-titled union is not doubled either.
    const allTitled: SchemaObject = {
      oneOf: [
        { ...byRadius, title: 'Drawing shape' },
        { ...bySide, title: 'Square' },
      ],
    };
    expect(schemaToTypeRef(allTitled, 'shape', 'Drawing')).toEqual(
      union([model('DrawingShape'), model('SquareDrawingShape')]),
    );
  });

  it('reordering the variants changes nothing but which one is bare', async () => {
    // Titled: the same names in either order.
    const forward = await parseWithoutWarnings(inFourContexts({ oneOf: [circle, square] }));
    const backward = await parseWithoutWarnings(inFourContexts({ oneOf: [square, circle] }));
    expect(backward.models.map((m) => m.name).sort()).toEqual(forward.models.map((m) => m.name).sort());
    expect(fieldTypesByModel(backward.models)['Drawing']!['shape']).toEqual(
      union([model('SquareDrawingShape'), model('CircleDrawingShape')]),
    );
    // Untitled: the first is bare, the other is still named from its own property, never by a counter.
    const radiusFirst = await parseWithoutWarnings(inFourContexts({ oneOf: [byRadius, bySide] }));
    const sideFirst = await parseWithoutWarnings(inFourContexts({ oneOf: [bySide, byRadius] }));
    expect(fieldTypesByModel(radiusFirst.models)['Drawing']!['shape']).toEqual(
      union([model('DrawingShape'), model('DrawingShapeWithSide')]),
    );
    expect(fieldTypesByModel(sideFirst.models)['Drawing']!['shape']).toEqual(
      union([model('DrawingShape'), model('DrawingShapeWithRadius')]),
    );
    expect(fieldTypesByModel(sideFirst.models)['DrawingShape']).toEqual({ side: num });
    expect(fieldTypesByModel(sideFirst.models)['DrawingShapeWithRadius']).toEqual({ radius: num });
    expectConsistent(sideFirst, ['Drawing']);
  });

  it('a const discriminator still wins over the distinguishing property, and a lone inline variant keeps the bare name', () => {
    const labeled: SchemaObject = {
      oneOf: [
        obj({ kind: { type: 'string', const: 'circle' }, radius: n }),
        obj({ kind: { type: 'string', const: 'square' }, side: n }),
      ],
    };
    expect(schemaToTypeRef(labeled, 'shape', 'Drawing')).toMatchObject({
      variants: [model('DrawingShape'), model('SquareDrawingShape')],
    });
    const results: Model[] = [];
    extractInlineModelsFromProperties({ type: 'object', properties: { shape: labeled } }, results, 'Drawing');
    expect(results.map((m) => m.name)).toEqual(['DrawingShape', 'SquareDrawingShape']);
    // A single inline variant (titled or not) has nothing to be told apart from.
    const lone: SchemaObject = { oneOf: [circle, { $ref: '#/components/schemas/Other' }] };
    expect(schemaToTypeRef(lone, 'shape', 'Drawing')).toEqual(union([model('DrawingShape'), model('Other')]));
  });

  it('a union sibling claims every name its variants mint, so array items step aside only when one matches', async () => {
    const visible = obj({ visible: { type: 'boolean' } });
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info: { title: 'siblings', version: '1' },
      paths: {},
      components: {
        schemas: {
          Drawing: obj({
            layers: { type: 'array', items: visible },
            // Mints DrawingLayer and DrawingLayerWithOpacity: `layers` steps aside.
            layer: { oneOf: [visible, obj({ opacity: n })] },
            tiles: { type: 'array', items: visible },
            // Mints SolidDrawingTile and FadeDrawingTile only: `tiles` keeps DrawingTile.
            tile: {
              oneOf: [
                obj({ visible: { type: 'boolean' } }, { title: 'Solid' }),
                obj({ opacity: n }, { title: 'Fade' }),
              ],
            },
          }),
        },
      },
    });
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      layers: { kind: 'array', items: model('DrawingLayersItem') },
      layer: union([model('DrawingLayer'), model('DrawingLayerWithOpacity')]),
      tiles: { kind: 'array', items: model('DrawingTile') },
      tile: union([model('SolidDrawingTile'), model('FadeDrawingTile')]),
    });
    expect(ir.models.map((m) => m.name).sort()).toEqual([
      'Drawing',
      'DrawingLayer',
      'DrawingLayerWithOpacity',
      'DrawingLayersItem',
      'DrawingTile',
      'FadeDrawingTile',
      'SolidDrawingTile',
    ]);
    expectConsistent(ir, ['Drawing']);
  });

  it('a request body that is itself a oneOf names its const-less variants the same way', async () => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info: { title: 'bodies', version: '1' },
      paths: {
        '/things': {
          post: {
            operationId: 'createThing',
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    oneOf: [
                      obj({ a: { type: 'string' } }),
                      obj({ b: { type: 'string' } }),
                      obj({ c: n }, { title: 'Third' }),
                      obj({ kind: { type: 'string', const: 'keyed' }, d: n }),
                      obj({ a: { type: 'string' } }, { description: 'the first shape again' }),
                    ],
                  },
                },
              },
            },
            responses: { '204': { description: 'ok' } },
          },
        },
      },
    });
    const op = ir.services.flatMap((s) => s.operations)[0]!;
    expect(op.requestBody).toEqual({
      kind: 'union',
      variants: [
        model('CreateThingRequest'),
        model('CreateThingRequestWithB'),
        model('ThirdCreateThingRequest'),
        model('KeyedCreateThingRequest'),
        model('CreateThingRequest4'),
      ],
      compositionKind: 'oneOf',
    });
    const types = fieldTypesByModel(ir.models);
    expect(types['CreateThingRequest']).toEqual({ a: str });
    expect(types['CreateThingRequestWithB']).toEqual({ b: str });
    expect(types['ThirdCreateThingRequest']).toEqual({ c: num });
    expect(types['KeyedCreateThingRequest']).toEqual({ kind: { kind: 'literal', value: 'keyed' }, d: num });
    expect(types['CreateThingRequest4']).toEqual({ a: str });
    expectConsistent(ir, []);
  });

  it('a response that is itself a oneOf materializes every const-less variant under the name the union references', async () => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info: { title: 'responses', version: '1' },
      paths: {
        '/thing': {
          get: {
            operationId: 'getThing',
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': { schema: { oneOf: [byRadius, bySide, { ...byPoints, title: 'Scored' }] } },
                },
              },
              '400': {
                description: 'bad',
                content: {
                  'application/json': {
                    schema: {
                      anyOf: [
                        obj({ message: { type: 'string' } }),
                        obj({ message: { type: 'string' }, error: { type: 'string' } }),
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    const op = ir.services.flatMap((s) => s.operations)[0]!;
    expect(op.response).toEqual(
      union([model('GetThingResponse'), model('GetThingResponseWithSide'), model('ScoredGetThingResponse')]),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['GetThingResponse']).toEqual({ radius: num });
    expect(types['GetThingResponseWithSide']).toEqual({ side: num });
    expect(types['ScoredGetThingResponse']).toEqual({ points: int });
    expectConsistent(ir, []);
    // Error unions are extracted under the operation-qualified error name
    // (#236), and their variant names follow the same rule.
    expect(op.errors).toEqual([
      {
        statusCode: 400,
        type: union([model('GetThingError400'), model('GetThingError400WithError')], 'anyOf'),
        description: 'bad',
      },
    ]);
    expect(types['GetThingError400']).toEqual({ message: str });
    expect(types['GetThingError400WithError']).toEqual({ message: str, error: str });
  });
});

describe("variant names step around the names the parent's other properties mint", () => {
  const num = { kind: 'primitive', type: 'number' };
  const str = { kind: 'primitive', type: 'string' };
  const model = (name: string) => ({ kind: 'model', name });
  const union = (variants: unknown[]) => ({ kind: 'union', compositionKind: 'oneOf', variants });
  const n: SchemaObject = { type: 'number' };
  const obj = (properties: Record<string, SchemaObject>, extra: SchemaObject = {}): SchemaObject => ({
    type: 'object',
    properties,
    ...extra,
  });
  const byRadius = obj({ radius: n });
  const bySide = obj({ side: n });
  const labeled = obj({ label: { type: 'string' } });

  /** Every model name referenced from any model field or any operation's body or response. */
  function referencedEverywhere(ir: Awaited<ReturnType<typeof parseSpec>>): Set<string> {
    const names = new Set<string>();
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if (record['kind'] === 'model' && typeof record['name'] === 'string') names.add(record['name']);
        Object.values(record).forEach(visit);
      }
    };
    for (const m of ir.models) visit(m.fields);
    for (const op of ir.services.flatMap((s) => s.operations)) {
      visit([op.requestBody, op.response, op.pagination?.envelopeFields]);
    }
    return names;
  }

  function expectConsistent(ir: Awaited<ReturnType<typeof parseSpec>>, roots: string[]): void {
    const referenced = referencedEverywhere(ir);
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name))).toEqual([]);
  }

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  /** The same properties on a component, an inline request body and an inline response. */
  const inThreeContexts = (properties: Record<string, SchemaObject>) => ({
    openapi: '3.1.0',
    info: { title: 'reserved names', version: '1' },
    paths: {
      '/drawings': {
        post: {
          operationId: 'createDrawing',
          requestBody: { content: { 'application/json': { schema: obj(properties) } } },
          responses: { '204': { description: 'ok' } },
        },
        get: {
          operationId: 'listDrawings',
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: obj({ id: { type: 'string' }, ...properties }) } },
            },
          },
        },
      },
    },
    components: { schemas: { Drawing: obj(properties) } },
  });
  const contexts: Array<[parent: string, base: string]> = [
    ['Drawing', 'DrawingShape'],
    ['CreateDrawingRequest', 'CreateDrawingRequestShape'],
    ['ListDrawingsResponse', 'ListDrawingsResponseShape'],
  ];

  it('the reported case: a sibling `shape_with_side` object keeps `<Base>WithSide`, the variant takes the counter, in either order', async () => {
    const shape: SchemaObject = { oneOf: [byRadius, bySide] };
    for (const properties of [
      { shape_with_side: labeled, shape },
      { shape, shape_with_side: labeled },
    ]) {
      const ir = await parseWithoutWarnings(inThreeContexts(properties));
      const types = fieldTypesByModel(ir.models);
      for (const [parent, base] of contexts) {
        expect(types[parent]!['shape_with_side']).toEqual(model(`${base}WithSide`));
        expect(types[parent]!['shape']).toEqual(union([model(base), model(`${base}2`)]));
        expect(types[`${base}WithSide`]).toEqual({ label: str });
        expect(types[base]).toEqual({ radius: num });
        expect(types[`${base}2`]).toEqual({ side: num });
      }
      expectConsistent(ir, ['Drawing']);
    }
  });

  it('a title that collides with a sibling model falls through to the distinguishing property', async () => {
    // The title "Drawing circle" prefixes the base to `DrawingCircleDrawingShape`,
    // which is exactly what a sibling `circle_drawing_shape` object mints.
    const ir = await parseWithoutWarnings(
      inThreeContexts({
        circle_drawing_shape: labeled,
        shape: { oneOf: [byRadius, { ...bySide, title: 'Drawing circle' }] },
      }),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']!['circle_drawing_shape']).toEqual(model('DrawingCircleDrawingShape'));
    expect(types['Drawing']!['shape']).toEqual(union([model('DrawingShape'), model('DrawingShapeWithSide')]));
    expect(types['DrawingCircleDrawingShape']).toEqual({ label: str });
    expect(types['DrawingShapeWithSide']).toEqual({ side: num });
    expectConsistent(ir, ['Drawing']);
  });

  it('a counter that collides with a sibling model keeps counting', async () => {
    const ir = await parseWithoutWarnings(
      inThreeContexts({
        shape2: labeled,
        shape: { oneOf: [byRadius, obj({ radius: { type: 'string' } })] },
      }),
    );
    const types = fieldTypesByModel(ir.models);
    for (const [parent, base] of contexts) {
      expect(types[parent]!['shape2']).toEqual(model(`${base}2`));
      expect(types[parent]!['shape']).toEqual(union([model(base), model(`${base}3`)]));
      expect(types[`${base}2`]).toEqual({ label: str });
      expect(types[`${base}3`]).toEqual({ radius: str });
    }
    expectConsistent(ir, ['Drawing']);
  });

  it('the reference and the extractor agree when handed the same sibling set', () => {
    const properties: Record<string, SchemaObject> = {
      shape_with_side: labeled,
      shape: { oneOf: [byRadius, bySide] },
    };
    const siblings = new Map(Object.entries(properties));
    expect(schemaToTypeRef(properties['shape']!, 'shape', 'Drawing', siblings)).toEqual(
      union([model('DrawingShape'), model('DrawingShape2')]),
    );
    const results: Model[] = [];
    extractInlineModelsFromProperties({ type: 'object', properties }, results, 'Drawing');
    expect(results.map((m) => m.name)).toEqual(['DrawingShapeWithSide', 'DrawingShape', 'DrawingShape2']);
  });
});

describe('a response that is itself a oneOf materializes every variant the union references', () => {
  const num = { kind: 'primitive', type: 'number' };
  const str = { kind: 'primitive', type: 'string' };
  const model = (name: string) => ({ kind: 'model', name });
  const nullable = (inner: unknown) => ({ kind: 'nullable', inner });
  const n: SchemaObject = { type: 'number' };
  const obj = (properties: Record<string, SchemaObject>, extra: SchemaObject = {}): SchemaObject => ({
    type: 'object',
    properties,
    ...extra,
  });
  const byRadius = obj({ radius: n });
  const nullableBySide = obj({ side: n }, { type: ['object', 'null'] });

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  const operation = (operationId: string, schema: Record<string, unknown>, parameters?: unknown[]) => ({
    openapi: '3.1.0',
    info: { title: 'nullable response variants', version: '1' },
    paths: {
      '/things': {
        get: {
          operationId,
          ...(parameters && { parameters }),
          responses: { '200': { description: 'ok', content: { 'application/json': { schema } } } },
        },
      },
    },
  });

  it('a direct response with a nullable second variant', async () => {
    const ir = await parseWithoutWarnings(operation('getThing', { oneOf: [byRadius, nullableBySide] }));
    const op = ir.services.flatMap((s) => s.operations)[0]!;
    expect(op.response).toEqual({
      kind: 'union',
      compositionKind: 'oneOf',
      variants: [model('GetThingResponse'), nullable(model('GetThingResponseWithSide'))],
    });
    const types = fieldTypesByModel(ir.models);
    expect(types['GetThingResponse']).toEqual({ radius: num });
    expect(types['GetThingResponseWithSide']).toEqual({ side: num });
    expect(ir.models.map((m) => m.name).sort()).toEqual(['GetThingResponse', 'GetThingResponseWithSide']);
  });

  it('a list item whose union has a nullable second variant', async () => {
    const ir = await parseWithoutWarnings(
      operation(
        'listThings',
        {
          type: 'object',
          properties: {
            object: { type: 'string', const: 'list' },
            data: {
              type: 'array',
              items: obj({ id: { type: 'string' }, shape: { oneOf: [byRadius, nullableBySide] } }),
            },
            list_metadata: obj({ before: { type: 'string' }, after: { type: 'string' } }),
          },
        },
        afterParam,
      ),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['ListThingsItem']).toEqual({
      id: str,
      shape: {
        kind: 'union',
        compositionKind: 'oneOf',
        variants: [model('ListThingsItemShape'), nullable(model('ListThingsItemShapeWithSide'))],
      },
    });
    expect(types['ListThingsItemShape']).toEqual({ radius: num });
    expect(types['ListThingsItemShapeWithSide']).toEqual({ side: num });
  });

  it('const-named variants carry the names the union references, not bare const names', async () => {
    const ir = await parseWithoutWarnings(
      operation('getThing', {
        oneOf: [
          obj({ kind: { type: 'string', const: 'circle' }, radius: n }),
          obj({ kind: { type: 'string', const: 'square' }, side: n }, { type: ['object', 'null'] }),
        ],
      }),
    );
    const op = ir.services.flatMap((s) => s.operations)[0]!;
    expect(op.response).toEqual({
      kind: 'union',
      compositionKind: 'oneOf',
      variants: [model('GetThingResponse'), nullable(model('SquareGetThingResponse'))],
      discriminator: { property: 'kind', mapping: { circle: 'GetThingResponse', square: 'SquareGetThingResponse' } },
    });
    expect(ir.models.map((m) => m.name).sort()).toEqual(['GetThingResponse', 'SquareGetThingResponse']);
    expect(fieldTypesByModel(ir.models)['SquareGetThingResponse']).toEqual({
      kind: { kind: 'literal', value: 'square' },
      side: num,
    });
  });
});

describe('title-mapped unions: the extracted models follow the discriminator mapping', () => {
  const num = { kind: 'primitive', type: 'number' };
  const str = { kind: 'primitive', type: 'string' };
  const model = (name: string) => ({ kind: 'model', name });
  const n: SchemaObject = { type: 'number' };
  const obj = (properties: Record<string, SchemaObject>, extra: SchemaObject = {}): SchemaObject => ({
    type: 'object',
    properties,
    ...extra,
  });
  // Every variant carries a title AND pins `kind`: the pre-existing
  // title-mapped path names the discriminator mapping from the titles.
  const circle = obj({ kind: { type: 'string', const: 'circle' }, radius: n }, { title: 'Circle' });
  const square = obj({ kind: { type: 'string', const: 'square' }, side: n }, { title: 'Square' });
  const titled: SchemaObject = { oneOf: [circle, square] };
  const mapped = {
    kind: 'union',
    compositionKind: 'oneOf',
    variants: [model('Circle'), model('Square')],
    discriminator: { property: 'kind', mapping: { circle: 'Circle', square: 'Square' } },
  };
  const circleFields = { kind: { kind: 'literal', value: 'circle' }, radius: num };
  const squareFields = { kind: { kind: 'literal', value: 'square' }, side: num };

  /** Every model ref and every discriminator mapping value, anywhere in a value. */
  function refsIn(value: unknown, out = new Set<string>()): Set<string> {
    if (Array.isArray(value)) value.forEach((v) => refsIn(v, out));
    else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (record['kind'] === 'model' && typeof record['name'] === 'string') out.add(record['name']);
      const discriminator = record['discriminator'] as { mapping?: Record<string, string> } | undefined;
      if (record['kind'] === 'union' && discriminator?.mapping)
        Object.values(discriminator.mapping).forEach((v) => out.add(v));
      Object.values(record).forEach((v) => refsIn(v, out));
    }
    return out;
  }

  /** Every reference and mapping value resolves to a model; every model other than `roots` is referenced. */
  function expectConsistent(ir: Awaited<ReturnType<typeof parseSpec>>, roots: string[]): void {
    const referenced = new Set<string>();
    for (const m of ir.models) refsIn(m.fields, referenced);
    for (const op of ir.services.flatMap((s) => s.operations)) {
      refsIn([op.requestBody, op.response, op.pagination?.envelopeFields], referenced);
    }
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name))).toEqual([]);
  }

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  const info = { title: 'title-mapped', version: '1' };
  const withComponents = (schemas: Record<string, SchemaObject>) => ({
    openapi: '3.1.0',
    info,
    paths: {},
    components: { schemas },
  });
  const withGet = (operationId: string, schema: SchemaObject, parameters?: unknown[]) => ({
    openapi: '3.1.0',
    info,
    paths: {
      '/things': {
        get: {
          operationId,
          ...(parameters && { parameters }),
          responses: { '200': { description: 'ok', content: { 'application/json': { schema } } } },
        },
      },
    },
  });

  it('as a direct response: the union, the mapping and the models all say Circle and Square', async () => {
    const ir = await parseWithoutWarnings(withGet('getThing', titled));
    const op = ir.services.flatMap((s) => s.operations)[0]!;
    expect(op.response).toEqual(mapped);
    const types = fieldTypesByModel(ir.models);
    expect(types['Circle']).toEqual(circleFields);
    expect(types['Square']).toEqual(squareFields);
    expect(ir.models.map((m) => m.name).sort()).toEqual(['Circle', 'Square']);
    expectConsistent(ir, []);
  });

  it('on a list item field', async () => {
    const ir = await parseWithoutWarnings(
      withGet(
        'listThings',
        obj({
          object: { type: 'string', const: 'list' },
          data: { type: 'array', items: obj({ id: { type: 'string' }, shape: titled }) },
          list_metadata: obj({ before: { type: 'string' }, after: { type: 'string' } }),
        }),
        afterParam,
      ),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['ListThingsItem']).toEqual({ id: str, shape: mapped });
    expect(types['Circle']).toEqual(circleFields);
    expect(types['Square']).toEqual(squareFields);
    expectConsistent(ir, []);
  });

  it.each([
    {
      label: 'a component field',
      spec: withComponents({ Drawing: obj({ shape: titled }) }),
      field: (types: Record<string, Record<string, unknown>>) => types['Drawing']!['shape'],
      roots: ['Drawing'],
    },
    {
      label: 'a request-body field',
      spec: {
        openapi: '3.1.0',
        info,
        paths: {
          '/things': {
            post: {
              operationId: 'createThing',
              requestBody: { content: { 'application/json': { schema: obj({ shape: titled }) } } },
              responses: { '204': { description: 'ok' } },
            },
          },
        },
      },
      field: (types: Record<string, Record<string, unknown>>) => types['CreateThingRequest']!['shape'],
      roots: [],
    },
    {
      label: 'the items of an array',
      spec: withComponents({ Drawing: obj({ markers: { type: 'array', items: titled } }) }),
      field: (types: Record<string, Record<string, unknown>>) =>
        (types['Drawing']!['markers'] as { items: unknown }).items,
      roots: ['Drawing'],
    },
  ])('as $label', async ({ spec, field, roots }) => {
    const ir = await parseWithoutWarnings(spec);
    const types = fieldTypesByModel(ir.models);
    expect(field(types)).toEqual(mapped);
    expect(types['Circle']).toEqual(circleFields);
    expect(types['Square']).toEqual(squareFields);
    expectConsistent(ir, roots);
  });

  it('two title-mapped unions beside each other share Circle and Square: a title names one shape', async () => {
    const ir = await parseWithoutWarnings(withComponents({ Drawing: obj({ shape: titled, marker: titled }) }));
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({ shape: mapped, marker: mapped });
    expect(types['Circle']).toEqual(circleFields);
    expect(types['Square']).toEqual(squareFields);
    expect(ir.models.map((m) => m.name).sort()).toEqual(['Circle', 'Drawing', 'Square']);
    expectConsistent(ir, ['Drawing']);
  });

  it('a title a sibling model already mints falls back to the title-prefixed base, and the mapping follows', async () => {
    // The title "Thing circle" resolves to `ThingCircle`, exactly what the sibling `circle` object mints.
    const ir = await parseWithoutWarnings(
      withComponents({
        Thing: obj({
          circle: obj({ label: { type: 'string' } }),
          shape: { oneOf: [{ ...circle, title: 'Thing circle' }, square] },
        }),
      }),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['Thing']).toEqual({
      circle: model('ThingCircle'),
      shape: {
        kind: 'union',
        compositionKind: 'oneOf',
        variants: [model('ThingCircleThingShape'), model('Square')],
        discriminator: { property: 'kind', mapping: { circle: 'ThingCircleThingShape', square: 'Square' } },
      },
    });
    expect(types['ThingCircle']).toEqual({ label: str });
    expect(types['ThingCircleThingShape']).toEqual(circleFields);
    expect(types['Square']).toEqual(squareFields);
    expectConsistent(ir, ['Thing']);
  });
});

describe('sibling reservation reaches every context, including array items and map values', () => {
  const num = { kind: 'primitive', type: 'number' };
  const str = { kind: 'primitive', type: 'string' };
  const model = (name: string) => ({ kind: 'model', name });
  const union = (variants: unknown[]) => ({ kind: 'union', compositionKind: 'oneOf', variants });
  const n: SchemaObject = { type: 'number' };
  const obj = (properties: Record<string, SchemaObject>, extra: SchemaObject = {}): SchemaObject => ({
    type: 'object',
    properties,
    ...extra,
  });
  const plain: SchemaObject = { oneOf: [obj({ radius: n }), obj({ side: n })] };
  const labeled = obj({ label: { type: 'string' } });

  function referencedEverywhere(ir: Awaited<ReturnType<typeof parseSpec>>): Set<string> {
    const names = new Set<string>();
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if (record['kind'] === 'model' && typeof record['name'] === 'string') names.add(record['name']);
        Object.values(record).forEach(visit);
      }
    };
    for (const m of ir.models) visit(m.fields);
    for (const op of ir.services.flatMap((s) => s.operations)) {
      visit([op.requestBody, op.response, op.pagination?.envelopeFields]);
    }
    return names;
  }

  function expectConsistent(ir: Awaited<ReturnType<typeof parseSpec>>, roots: string[]): void {
    const referenced = referencedEverywhere(ir);
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name))).toEqual([]);
  }

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  const info = { title: 'reserved everywhere', version: '1' };
  const withComponents = (schemas: Record<string, SchemaObject>) => ({
    openapi: '3.1.0',
    info,
    paths: {},
    components: { schemas },
  });

  /** `shape_with_side` beside the `shape` union, the sibling first and the sibling last. */
  const orders: Array<[string, Record<string, SchemaObject>]> = [
    ['sibling first', { shape_with_side: labeled, shape: plain }],
    ['sibling last', { shape: plain, shape_with_side: labeled }],
  ];

  it.each(orders)('in a nested object, %s', async (_order, properties) => {
    const ir = await parseWithoutWarnings(withComponents({ Drawing: obj({ inner: obj(properties) }) }));
    const types = fieldTypesByModel(ir.models);
    expect(types['DrawingInner']).toMatchObject({
      shape_with_side: model('DrawingInnerShapeWithSide'),
      shape: union([model('DrawingInnerShape'), model('DrawingInnerShape2')]),
    });
    expect(types['DrawingInnerShapeWithSide']).toEqual({ label: str });
    expect(types['DrawingInnerShape2']).toEqual({ side: num });
    expectConsistent(ir, ['Drawing']);
  });

  it.each(orders)('in an array item object, %s', async (_order, properties) => {
    const ir = await parseWithoutWarnings(
      withComponents({ Drawing: obj({ items: { type: 'array', items: obj(properties) } }) }),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['DrawingItem']).toMatchObject({
      shape_with_side: model('DrawingItemShapeWithSide'),
      shape: union([model('DrawingItemShape'), model('DrawingItemShape2')]),
    });
    expect(types['DrawingItemShapeWithSide']).toEqual({ label: str });
    expect(types['DrawingItemShape2']).toEqual({ side: num });
    expectConsistent(ir, ['Drawing']);
  });

  it.each(orders)('on a list-item envelope, %s', async (_order, properties) => {
    const ir = await parseWithoutWarnings({
      openapi: '3.1.0',
      info,
      paths: {
        '/things': {
          get: {
            operationId: 'listThings',
            parameters: afterParam,
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: obj({
                      object: { type: 'string', const: 'list' },
                      data: { type: 'array', items: obj({ id: { type: 'string' }, ...properties }) },
                      list_metadata: obj({ before: { type: 'string' }, after: { type: 'string' } }),
                    }),
                  },
                },
              },
            },
          },
        },
      },
    });
    const types = fieldTypesByModel(ir.models);
    expect(types['ListThingsItem']).toMatchObject({
      shape_with_side: model('ListThingsItemShapeWithSide'),
      shape: union([model('ListThingsItemShape'), model('ListThingsItemShape2')]),
    });
    expect(types['ListThingsItemShapeWithSide']).toEqual({ label: str });
    expect(types['ListThingsItemShape2']).toEqual({ side: num });
    expectConsistent(ir, []);
  });

  it('a union among array items, map values or nested array items steps around a sibling model too', async () => {
    const ir = await parseWithoutWarnings(
      withComponents({
        Drawing: obj({
          marker_with_side: labeled,
          markers: { type: 'array', items: plain },
          layers: { type: 'object', additionalProperties: plain },
          layer_with_side: labeled,
          grid_with_side: labeled,
          grids: { type: 'array', items: { type: 'array', items: plain } },
        }),
      }),
    );
    const types = fieldTypesByModel(ir.models);
    // The sibling claims the singular name's `WithSide` candidate, so the
    // items/values step aside to `<Field>Item` / `<Field>Value` and their
    // variants are named from there; the sibling models keep their names.
    expect(types['Drawing']).toEqual({
      marker_with_side: model('DrawingMarkerWithSide'),
      markers: { kind: 'array', items: union([model('DrawingMarkersItem'), model('DrawingMarkersItemWithSide')]) },
      layers: { kind: 'map', valueType: union([model('DrawingLayersValue'), model('DrawingLayersValueWithSide')]) },
      layer_with_side: model('DrawingLayerWithSide'),
      grid_with_side: model('DrawingGridWithSide'),
      grids: {
        kind: 'array',
        items: { kind: 'array', items: union([model('DrawingGridsItem'), model('DrawingGridsItemWithSide')]) },
      },
    });
    for (const sibling of ['DrawingMarkerWithSide', 'DrawingLayerWithSide', 'DrawingGridWithSide']) {
      expect(types[sibling]).toEqual({ label: str });
    }
    for (const second of ['DrawingMarkersItemWithSide', 'DrawingLayersValueWithSide', 'DrawingGridsItemWithSide']) {
      expect(types[second]).toEqual({ side: num });
    }
    expectConsistent(ir, ['Drawing']);
  });

  it('a reserved set handed down to array items is honored by the reference and the extractor alike', () => {
    // With no sibling set in play nothing steps aside, so only the handed-down
    // reservation keeps the `{ side }` variant off `DrawingMarkerWithSide`.
    const markers: SchemaObject = { type: 'array', items: plain };
    const reserved = new Set(['DrawingMarkerWithSide']);
    expect(schemaToTypeRef(markers, 'markers', 'Drawing', undefined, reserved)).toEqual({
      kind: 'array',
      items: union([model('DrawingMarker'), model('DrawingMarker2')]),
    });
    const results: Model[] = [];
    extractInlineModelsFromProperties({ properties: { markers } }, results, 'Drawing', undefined, undefined, reserved);
    expect(results.map((m) => m.name)).toEqual(['DrawingMarker', 'DrawingMarker2']);
    expect(fieldTypesByModel(results)['DrawingMarker2']).toEqual({ side: num });
  });
});

describe('matching titles across sibling unions terminate and share one model (the title hang)', () => {
  const num = { kind: 'primitive', type: 'number' };
  const model = (name: string) => ({ kind: 'model', name });
  const n: SchemaObject = { type: 'number' };
  const obj = (properties: Record<string, SchemaObject>, extra: SchemaObject = {}): SchemaObject => ({
    type: 'object',
    properties,
    ...extra,
  });
  const circle = obj({ kind: { type: 'string', const: 'circle' }, radius: n }, { title: 'Circle' });
  const square = obj({ kind: { type: 'string', const: 'square' }, side: n }, { title: 'Square' });
  const titled: SchemaObject = { oneOf: [circle, square] };
  const plain: SchemaObject = { oneOf: [obj({ radius: n }), obj({ side: n })] };
  const arr = (items: SchemaObject): SchemaObject => ({ type: 'array', items });
  const map = (values: SchemaObject): SchemaObject => ({ type: 'object', additionalProperties: values });
  const mapped = {
    kind: 'union',
    compositionKind: 'oneOf',
    variants: [model('Circle'), model('Square')],
    discriminator: { property: 'kind', mapping: { circle: 'Circle', square: 'Square' } },
  };
  const circleFields = { kind: { kind: 'literal', value: 'circle' }, radius: num };
  const squareFields = { kind: { kind: 'literal', value: 'square' }, side: num };

  /** Every model ref and every discriminator mapping value, anywhere in a value. */
  function refsIn(value: unknown, out = new Set<string>()): Set<string> {
    if (Array.isArray(value)) value.forEach((v) => refsIn(v, out));
    else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (record['kind'] === 'model' && typeof record['name'] === 'string') out.add(record['name']);
      const discriminator = record['discriminator'] as { mapping?: Record<string, string> } | undefined;
      if (record['kind'] === 'union' && discriminator?.mapping)
        Object.values(discriminator.mapping).forEach((v) => out.add(v));
      Object.values(record).forEach((v) => refsIn(v, out));
    }
    return out;
  }

  /** Every reference and mapping value resolves to a model; every model other than `roots` is referenced. */
  function expectConsistent(ir: Awaited<ReturnType<typeof parseSpec>>, roots: string[]): void {
    const referenced = new Set<string>();
    for (const m of ir.models) refsIn(m.fields, referenced);
    for (const op of ir.services.flatMap((s) => s.operations)) {
      refsIn([op.requestBody, op.response, op.pagination?.envelopeFields], referenced);
    }
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name))).toEqual([]);
  }

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  const withDrawing = (properties: Record<string, SchemaObject>) => ({
    openapi: '3.1.0',
    info: { title: 'title hang', version: '1' },
    paths: {},
    components: { schemas: { Drawing: obj(properties) } },
  });

  // Each case parses (no hang), names deterministically, and the two unions
  // share the title-named models: a title names one shape wherever it appears.
  it.each<{ label: string; properties: Record<string, SchemaObject>; drawing: Record<string, unknown> }>([
    {
      label: 'the reported case: two sibling arrays of titled items',
      properties: { shapes: arr(titled), markers: arr(titled) },
      drawing: { shapes: { kind: 'array', items: mapped }, markers: { kind: 'array', items: mapped } },
    },
    {
      label: 'two sibling maps of titled values',
      properties: { layers: map(titled), tiles: map(titled) },
      drawing: { layers: { kind: 'map', valueType: mapped }, tiles: { kind: 'map', valueType: mapped } },
    },
    {
      label: 'two sibling unions at field level',
      properties: { shape: titled, marker: titled },
      drawing: { shape: mapped, marker: mapped },
    },
    {
      label: 'a field, an array and a map, all with the same titled items',
      properties: { shape: titled, shapes: arr(titled), layers: map(titled) },
      drawing: { shape: mapped, shapes: { kind: 'array', items: mapped }, layers: { kind: 'map', valueType: mapped } },
    },
  ])('$label', async ({ properties, drawing }) => {
    const ir = await parseWithoutWarnings(withDrawing(properties));
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual(drawing);
    expect(types['Circle']).toEqual(circleFields);
    expect(types['Square']).toEqual(squareFields);
    expect(ir.models.map((m) => m.name).sort()).toEqual(['Circle', 'Drawing', 'Square']);
    expectConsistent(ir, ['Drawing']);
  });

  it('context-free names never drive a step-aside, so the search is not even entered for them', () => {
    expect(
      elementContextDecision(
        'shapes',
        'item',
        new Map([
          ['shapes', arr(titled)],
          ['markers', arr(titled)],
        ]),
        'Drawing',
        titled,
      ),
    ).toEqual({ context: 'shapes', reason: 'nothing-minted' });
    expect(
      elementContextDecision(
        'layers',
        'value',
        new Map([
          ['layers', map(titled)],
          ['tiles', map(titled)],
        ]),
        'Drawing',
        titled,
      ),
    ).toEqual({ context: 'layers', reason: 'nothing-minted' });
  });

  it('the no-progress rule, not the attempt cap, stops a search whose names never change', () => {
    const tried: string[] = [];
    const constant = (candidate: string): string[] => {
      tried.push(candidate);
      return ['Circle', 'Square'];
    };
    expect(
      firstFreeElementContext('shapes', 'item', new Set(['Circle', 'Square']), constant, ['Circle', 'Square']),
    ).toEqual({ context: 'shapes_item', reason: 'no-progress' });
    expect(tried).toEqual(['shapes_item']);
    expect(tried.length).toBeLessThan(MAX_ELEMENT_CONTEXT_ATTEMPTS);

    // The cap is only the last resort: names that keep changing but stay claimed.
    const everClaimed = (candidate: string): string[] => ['Claimed', candidate];
    expect(
      firstFreeElementContext('shapes', 'item', new Set(['Claimed']), everClaimed, ['Claimed', 'shapes'], 5),
    ).toEqual({
      context: 'shapes_array_item4',
      reason: 'cap',
    });
    // And a candidate that frees itself wins before either rule: the first
    // candidate changes the names (so there is progress) but is still claimed,
    // the second is free.
    const freesAtSecond = (candidate: string): string[] => (candidate === 'shapes_item' ? ['Claimed'] : [candidate]);
    expect(firstFreeElementContext('shapes', 'item', new Set(['Claimed']), freesAtSecond, ['DrawingShape'])).toEqual({
      context: 'shapes_array_item',
      reason: 'free',
    });
  });

  it('a plain union among items still steps around a context-free title equal to its singular name, and terminates', async () => {
    // `markers` is title-mapped with a variant titled "Drawing shape" — the
    // context-free name `DrawingShape` — which is exactly what the plain
    // items of `shapes` would be named: they step aside (`free`), while the
    // title itself falls back because `shapes` mints `DrawingShape` in isolation.
    const titledDrawingShape: SchemaObject = { oneOf: [{ ...circle, title: 'Drawing shape' }, square] };
    const properties = { shapes: arr(plain), markers: arr(titledDrawingShape) };
    expect(elementContextDecision('shapes', 'item', new Map(Object.entries(properties)), 'Drawing', plain)).toEqual({
      context: 'shapes_item',
      reason: 'free',
    });

    const ir = await parseWithoutWarnings(withDrawing(properties));
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      shapes: {
        kind: 'array',
        items: {
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [model('DrawingShapesItem'), model('DrawingShapesItemWithSide')],
        },
      },
      markers: {
        kind: 'array',
        items: {
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [model('DrawingShapeDrawingMarker'), model('Square')],
          discriminator: { property: 'kind', mapping: { circle: 'DrawingShapeDrawingMarker', square: 'Square' } },
        },
      },
    });
    expect(types['DrawingShapeDrawingMarker']).toEqual(circleFields);
    expect(types['DrawingShapesItemWithSide']).toEqual({ side: num });
    expectConsistent(ir, ['Drawing']);
  });
});

describe('a title-named model is shared only between variants of the identical shape', () => {
  const num = { kind: 'primitive', type: 'number' };
  const model = (name: string) => ({ kind: 'model', name });
  const n: SchemaObject = { type: 'number' };
  const obj = (properties: Record<string, SchemaObject>, extra: SchemaObject = {}): SchemaObject => ({
    type: 'object',
    properties,
    ...extra,
  });
  const circle = (fields: Record<string, SchemaObject>): SchemaObject =>
    obj({ kind: { type: 'string', const: 'circle' }, ...fields }, { title: 'Circle' });
  const square = (fields: Record<string, SchemaObject>): SchemaObject =>
    obj({ kind: { type: 'string', const: 'square' }, ...fields }, { title: 'Square' });
  const byRadius: SchemaObject = { oneOf: [circle({ radius: n }), square({ side: n })] };
  const byDiameter: SchemaObject = { oneOf: [circle({ diameter: n }), square({ side: n })] };
  const byArea: SchemaObject = { oneOf: [circle({ radius: n }), square({ area: n })] };
  const arr = (items: SchemaObject): SchemaObject => ({ type: 'array', items });
  const map = (values: SchemaObject): SchemaObject => ({ type: 'object', additionalProperties: values });
  const unionOf = (first: string, second: string) => ({
    kind: 'union',
    compositionKind: 'oneOf',
    variants: [model(first), model(second)],
    discriminator: { property: 'kind', mapping: { circle: first, square: second } },
  });
  const kind = (value: string) => ({ kind: { kind: 'literal', value } });

  /** Every model ref and every discriminator mapping value, anywhere in a value. */
  function refsIn(value: unknown, out = new Set<string>()): Set<string> {
    if (Array.isArray(value)) value.forEach((v) => refsIn(v, out));
    else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (record['kind'] === 'model' && typeof record['name'] === 'string') out.add(record['name']);
      const discriminator = record['discriminator'] as { mapping?: Record<string, string> } | undefined;
      if (record['kind'] === 'union' && discriminator?.mapping)
        Object.values(discriminator.mapping).forEach((v) => out.add(v));
      Object.values(record).forEach((v) => refsIn(v, out));
    }
    return out;
  }

  function expectConsistent(ir: Awaited<ReturnType<typeof parseSpec>>, roots: string[]): void {
    const referenced = new Set<string>();
    for (const m of ir.models) refsIn(m.fields, referenced);
    for (const op of ir.services.flatMap((s) => s.operations)) {
      refsIn([op.requestBody, op.response, op.pagination?.envelopeFields], referenced);
    }
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name))).toEqual([]);
  }

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<Awaited<ReturnType<typeof parseSpec>>> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  const withDrawing = (properties: Record<string, SchemaObject>) => ({
    openapi: '3.1.0',
    info: { title: 'shared titles', version: '1' },
    paths: {},
    components: { schemas: { Drawing: obj(properties) } },
  });

  it('the reported case: Circle differs (radius vs diameter), so both unions fall back to a context-qualified Circle and share Square', async () => {
    const ir = await parseWithoutWarnings(withDrawing({ shape: byRadius, marker: byDiameter }));
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      shape: unionOf('CircleDrawingShape', 'Square'),
      marker: unionOf('CircleDrawingMarker', 'Square'),
    });
    expect(types['CircleDrawingShape']).toEqual({ ...kind('circle'), radius: num });
    expect(types['CircleDrawingMarker']).toEqual({ ...kind('circle'), diameter: num });
    expect(types['Square']).toEqual({ ...kind('square'), side: num });
    expect(ir.models.map((m) => m.name).sort()).toEqual([
      'CircleDrawingMarker',
      'CircleDrawingShape',
      'Drawing',
      'Square',
    ]);
    expectConsistent(ir, ['Drawing']);
  });

  it('identical shapes still share one model under the bare title', async () => {
    const ir = await parseWithoutWarnings(withDrawing({ shape: byRadius, marker: byRadius }));
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({ shape: unionOf('Circle', 'Square'), marker: unionOf('Circle', 'Square') });
    expect(types['Circle']).toEqual({ ...kind('circle'), radius: num });
    expect(ir.models.map((m) => m.name).sort()).toEqual(['Circle', 'Drawing', 'Square']);
    expectConsistent(ir, ['Drawing']);
  });

  it('when only Square differs, Circle is shared and Square splits per union', async () => {
    const ir = await parseWithoutWarnings(withDrawing({ shape: byRadius, marker: byArea }));
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      shape: unionOf('Circle', 'SquareDrawingShape'),
      marker: unionOf('Circle', 'SquareDrawingMarker'),
    });
    expect(types['Circle']).toEqual({ ...kind('circle'), radius: num });
    expect(types['SquareDrawingShape']).toEqual({ ...kind('square'), side: num });
    expect(types['SquareDrawingMarker']).toEqual({ ...kind('square'), area: num });
    expect(ir.models.map((m) => m.name).sort()).toEqual([
      'Circle',
      'Drawing',
      'SquareDrawingMarker',
      'SquareDrawingShape',
    ]);
    expectConsistent(ir, ['Drawing']);
  });

  it.each<{
    label: string;
    properties: Record<string, SchemaObject>;
    drawing: Record<string, unknown>;
    models: string[];
  }>([
    {
      label: 'array items',
      properties: { shapes: arr(byRadius), markers: arr(byDiameter) },
      drawing: {
        shapes: { kind: 'array', items: unionOf('CircleDrawingShape', 'Square') },
        markers: { kind: 'array', items: unionOf('CircleDrawingMarker', 'Square') },
      },
      models: ['CircleDrawingMarker', 'CircleDrawingShape', 'Drawing', 'Square'],
    },
    {
      label: 'map values',
      properties: { layers: map(byRadius), tiles: map(byDiameter) },
      drawing: {
        layers: { kind: 'map', valueType: unionOf('CircleDrawingLayer', 'Square') },
        tiles: { kind: 'map', valueType: unionOf('CircleDrawingTile', 'Square') },
      },
      models: ['CircleDrawingLayer', 'CircleDrawingTile', 'Drawing', 'Square'],
    },
    {
      label: 'array items where only Square differs',
      properties: { shapes: arr(byRadius), markers: arr(byArea) },
      drawing: {
        shapes: { kind: 'array', items: unionOf('Circle', 'SquareDrawingShape') },
        markers: { kind: 'array', items: unionOf('Circle', 'SquareDrawingMarker') },
      },
      models: ['Circle', 'Drawing', 'SquareDrawingMarker', 'SquareDrawingShape'],
    },
  ])('the same under $label', async ({ properties, drawing, models }) => {
    const ir = await parseWithoutWarnings(withDrawing(properties));
    expect(fieldTypesByModel(ir.models)['Drawing']).toEqual(drawing);
    expect(ir.models.map((m) => m.name).sort()).toEqual(models);
    expectConsistent(ir, ['Drawing']);
  });

  it('the fallback names are context-dependent, so the items search still terminates without being entered', () => {
    expect(
      elementContextDecision(
        'shapes',
        'item',
        new Map([
          ['shapes', arr(byRadius)],
          ['markers', arr(byDiameter)],
        ]),
        'Drawing',
        byRadius,
      ),
    ).toEqual({ context: 'shapes', reason: 'nothing-minted' });
    expect(
      elementContextDecision(
        'layers',
        'value',
        new Map([
          ['layers', map(byRadius)],
          ['tiles', map(byDiameter)],
        ]),
        'Drawing',
        byRadius,
      ),
    ).toEqual({ context: 'layers', reason: 'nothing-minted' });
  });

  it('a kept title is reported context-free and a fallen-back one context-dependent', () => {
    expect([...nameInlineVariantEntries(byRadius, 'DrawingShape', new Set(['Circle'])).values()]).toEqual([
      { name: 'CircleDrawingShape', contextFree: false },
      { name: 'Square', contextFree: true },
    ]);
    // In isolation, a title two variants of one union share falls back for the second.
    const twice: SchemaObject = { oneOf: [circle({ radius: n }), circle({ diameter: n })] };
    expect(
      mintedInlineNameEntries('shape', twice, 'Drawing').map(({ name, contextFree }) => ({ name, contextFree })),
    ).toEqual([
      { name: 'Circle', contextFree: true },
      { name: 'CircleDrawingShape', contextFree: false },
    ]);
  });
});

describe('a title two unions give different shapes at different depths of one root (#267)', () => {
  const num = { kind: 'primitive', type: 'number' };
  const model = (name: string) => ({ kind: 'model', name });
  const n: SchemaObject = { type: 'number' };
  const obj = (properties: Record<string, SchemaObject>, extra: SchemaObject = {}): SchemaObject => ({
    type: 'object',
    properties,
    ...extra,
  });
  const circle = (fields: Record<string, SchemaObject>): SchemaObject =>
    obj({ kind: { const: 'circle' }, ...fields }, { title: 'Circle' });
  const square = (fields: Record<string, SchemaObject>): SchemaObject =>
    obj({ kind: { const: 'square' }, ...fields }, { title: 'Square' });
  // The issue's two unions: `Circle` and `Square` both differ between them.
  const byRadius = (): SchemaObject => ({ oneOf: [circle({ radius: n }), square({ side: n })] });
  const byDiameter = (): SchemaObject => ({ oneOf: [circle({ diameter: n }), square({ len: n })] });
  // `Circle` identical, `Square` different.
  const byArea = (): SchemaObject => ({ oneOf: [circle({ radius: n }), square({ area: n })] });
  /** The issue's schema: a `shape` union beside a `marker` object holding a second `shape` union. */
  const nested = (top: SchemaObject, inner: SchemaObject): SchemaObject =>
    obj({ shape: top, marker: obj({ shape: inner }) });
  const unionOf = (first: string, second: string) => ({
    kind: 'union',
    compositionKind: 'oneOf',
    variants: [model(first), model(second)],
    discriminator: { property: 'kind', mapping: { circle: first, square: second } },
  });
  const kind = (value: string) => ({ kind: { kind: 'literal', value } });
  const doc = (body: Record<string, unknown>) => ({
    openapi: '3.1.0',
    info: { title: 'depth', version: '1' },
    ...body,
  });
  const modelNames = (ir: ApiSpec): string[] => ir.models.map((m) => m.name).sort();

  /** Every type reference an operation carries, at every site a model can be reached from. */
  function operationTypeRefs(op: Operation): TypeRef[] {
    const params = [...op.pathParams, ...op.queryParams, ...op.headerParams, ...(op.cookieParams ?? [])];
    return [
      op.response,
      ...(op.requestBody ? [op.requestBody] : []),
      ...(op.successResponses ?? []).map((r) => r.type),
      ...op.errors.flatMap((e) => (e.type ? [e.type] : [])),
      ...collectResponseBodyTypes(op).map((r) => r.type),
      ...collectResponseHeaders(op).map((h) => h.type),
      ...(op.pagination ? [op.pagination.itemType, ...(op.pagination.envelopeFields ?? []).map((f) => f.type)] : []),
      ...params.map((p) => p.type),
    ];
  }

  /** Every model reference resolves, and every model but `roots` is referenced from somewhere. */
  function expectConsistent(ir: ApiSpec, roots: string[]): void {
    const referenced = new Set<string>();
    const refs: TypeRef[] = [
      ...ir.models.flatMap((m) => m.fields.map((f) => f.type)),
      ...ir.services.flatMap((s) => s.operations.flatMap(operationTypeRefs)),
      ...(ir.webhooks ?? []).flatMap(collectWebhookTypeRefs),
    ];
    for (const ref of refs) {
      for (const name of collectModelRefs(ref)) referenced.add(name);
      for (const target of mappingTargets(ref)) referenced.add(target);
    }
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name)).sort()).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name)).sort()).toEqual([]);
  }

  /** Every discriminator mapping target of every union anywhere in a type reference. */
  function mappingTargets(ref: TypeRef, out: string[] = []): string[] {
    switch (ref.kind) {
      case 'union':
        out.push(...Object.values(ref.discriminator?.mapping ?? {}));
        for (const variant of ref.variants) mappingTargets(variant, out);
        break;
      case 'array':
        mappingTargets(ref.items, out);
        break;
      case 'nullable':
        mappingTargets(ref.inner, out);
        break;
      case 'map':
        mappingTargets(ref.valueType, out);
        if (ref.keyType) mappingTargets(ref.keyType, out);
        break;
      default:
        break;
    }
    return out;
  }

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<ApiSpec> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }

  /** What the root model and the models under it look like once neither title is kept. */
  function expectBothQualified(ir: ApiSpec, root: string): void {
    const types = fieldTypesByModel(ir.models);
    expect(types[root]).toEqual({
      shape: unionOf(`Circle${root}Shape`, `Square${root}Shape`),
      marker: model(`${root}Marker`),
    });
    expect(types[`${root}Marker`]).toEqual({
      shape: unionOf(`Circle${root}MarkerShape`, `Square${root}MarkerShape`),
    });
    expect(types[`Circle${root}Shape`]).toEqual({ ...kind('circle'), radius: num });
    expect(types[`Square${root}Shape`]).toEqual({ ...kind('square'), side: num });
    expect(types[`Circle${root}MarkerShape`]).toEqual({ ...kind('circle'), diameter: num });
    expect(types[`Square${root}MarkerShape`]).toEqual({ ...kind('square'), len: num });
    expect(ir.models.some((m) => m.name === 'Circle' || m.name === 'Square')).toBe(false);
    expectConsistent(ir, [root]);
  }

  it('the reported case: a default response whose `shape` and `marker.shape` both title a Circle and a Square of different shapes', async () => {
    const ir = await parseWithoutWarnings(
      doc({
        paths: {
          '/drawings': {
            get: {
              operationId: 'getDrawing',
              responses: {
                '204': { description: 'ok' },
                default: {
                  description: 'err',
                  content: { 'application/json': { schema: nested(byRadius(), byDiameter()) } },
                },
              },
            },
          },
        },
      }),
    );
    // Neither union keeps the bare title: the `{ kind, diameter }` variant is
    // extracted under its own name and the deeper mapping dispatches to it.
    expectBothQualified(ir, 'GetDrawingDefaultResponse');
    expect(modelNames(ir)).toEqual([
      'CircleGetDrawingDefaultResponseMarkerShape',
      'CircleGetDrawingDefaultResponseShape',
      'GetDrawingDefaultResponse',
      'GetDrawingDefaultResponseMarker',
      'SquareGetDrawingDefaultResponseMarkerShape',
      'SquareGetDrawingDefaultResponseShape',
    ]);
    const op = ir.services[0]!.operations[0]!;
    expect(op.defaultResponse?.type).toEqual(model('GetDrawingDefaultResponse'));
  });

  const op = (operationId: string, body: Record<string, unknown>) => ({
    paths: { '/drawings': { get: { operationId, ...body } } },
  });
  const json = (schema: SchemaObject) => ({ content: { 'application/json': { schema } } });

  it.each<{ label: string; spec: Record<string, unknown>; root: string }>([
    {
      label: 'a component schema',
      spec: doc({ paths: {}, components: { schemas: { Drawing: nested(byRadius(), byDiameter()) } } }),
      root: 'Drawing',
    },
    {
      label: 'a request body',
      spec: doc({
        paths: {
          '/drawings': {
            post: {
              operationId: 'createDrawing',
              requestBody: json(nested(byRadius(), byDiameter())),
              responses: { '204': { description: 'ok' } },
            },
          },
        },
      }),
      root: 'CreateDrawingRequest',
    },
    {
      label: 'a 2xx response',
      spec: doc(
        op('getDrawing', { responses: { '200': { description: 'ok', ...json(nested(byRadius(), byDiameter())) } } }),
      ),
      root: 'GetDrawingResponse',
    },
    {
      label: 'an error response',
      spec: doc(
        op('getDrawing', {
          responses: {
            '204': { description: 'ok' },
            '404': { description: 'gone', ...json(nested(byRadius(), byDiameter())) },
          },
        }),
      ),
      root: 'GetDrawingError404',
    },
    {
      label: 'a range response',
      spec: doc(
        op('getDrawing', {
          responses: {
            '204': { description: 'ok' },
            '4XX': { description: 'bad', ...json(nested(byRadius(), byDiameter())) },
          },
        }),
      ),
      root: 'GetDrawingError4Xx',
    },
    {
      label: 'a response header',
      spec: doc(
        op('getDrawing', {
          responses: {
            '204': { description: 'ok', headers: { 'X-Meta': { schema: nested(byRadius(), byDiameter()) } } },
          },
        }),
      ),
      root: 'DrawingsXMeta',
    },
    {
      label: 'a secondary media type',
      spec: doc(
        op('getDrawing', {
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': { schema: { type: 'string' } },
                'application/vnd.drawing+json': { schema: nested(byRadius(), byDiameter()) },
              },
            },
          },
        }),
      ),
      root: 'GetDrawingApplicationVndDrawingJsonResponse',
    },
    {
      label: 'a webhook payload',
      spec: doc({
        paths: {},
        webhooks: {
          drawingCreated: {
            post: {
              operationId: 'drawingCreated',
              requestBody: json(nested(byRadius(), byDiameter())),
              responses: { '204': { description: 'ok' } },
            },
          },
        },
      }),
      root: 'DrawingCreatedPayload',
    },
    {
      label: 'a request body under components/requestBodies',
      spec: doc({
        paths: {
          '/drawings': {
            post: {
              operationId: 'createDrawing',
              requestBody: { $ref: '#/components/requestBodies/Drawing' },
              responses: { '204': { description: 'ok' } },
            },
          },
        },
        components: { requestBodies: { Drawing: json(nested(byRadius(), byDiameter())) } },
      }),
      root: 'CreateDrawingRequest',
    },
    {
      label: 'a response under components/responses',
      spec: doc({
        paths: {
          '/drawings': {
            get: { operationId: 'getDrawing', responses: { '200': { $ref: '#/components/responses/Drawing' } } },
          },
        },
        components: { responses: { Drawing: { description: 'ok', ...json(nested(byRadius(), byDiameter())) } } },
      }),
      // A body from `components/responses` is named after the component.
      root: 'DrawingResponse',
    },
    {
      // A header name is a name, not a specification extension (Greptile round 2).
      label: 'a response header named `x-meta`',
      spec: doc(
        op('getDrawing', {
          responses: {
            '204': { description: 'ok', headers: { 'x-meta': { schema: nested(byRadius(), byDiameter()) } } },
          },
        }),
      ),
      root: 'DrawingsXMeta',
    },
    {
      label: 'a media type named `x-custom/json`',
      spec: doc(
        op('getDrawing', {
          responses: {
            '200': { description: 'ok', content: { 'x-custom/json': { schema: nested(byRadius(), byDiameter()) } } },
          },
        }),
      ),
      root: 'GetDrawingResponse',
    },
    {
      label: 'a component schema named `x-thing`',
      spec: doc({ paths: {}, components: { schemas: { 'x-thing': nested(byRadius(), byDiameter()) } } }),
      root: 'XThing',
    },
    {
      label: 'a path `/x-ray`',
      spec: doc({
        paths: {
          '/x-ray': {
            get: {
              operationId: 'getXRay',
              responses: { '200': { description: 'ok', ...json(nested(byRadius(), byDiameter())) } },
            },
          },
        },
      }),
      root: 'GetXRayResponse',
    },
  ])('the same under $label', async ({ spec, root }) => {
    expectBothQualified(await parseWithoutWarnings(spec), root);
  });

  it('is decided by shape, not by depth or declaration order', async () => {
    // The deeper union first in the document, and the shallower one holding
    // the `{ diameter }` shape: the same names, swapped with the shapes.
    const ir = await parseWithoutWarnings(
      doc({
        paths: {},
        components: { schemas: { Drawing: obj({ marker: obj({ shape: byRadius() }), shape: byDiameter() }) } },
      }),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      marker: model('DrawingMarker'),
      shape: unionOf('CircleDrawingShape', 'SquareDrawingShape'),
    });
    expect(types['DrawingMarker']).toEqual({ shape: unionOf('CircleDrawingMarkerShape', 'SquareDrawingMarkerShape') });
    expect(types['CircleDrawingShape']).toEqual({ ...kind('circle'), diameter: num });
    expect(types['CircleDrawingMarkerShape']).toEqual({ ...kind('circle'), radius: num });
    expectConsistent(ir, ['Drawing']);
  });

  it('reaches any depth: three levels down, through array items and map values', async () => {
    const arr = (items: SchemaObject): SchemaObject => ({ type: 'array', items });
    const map = (values: SchemaObject): SchemaObject => ({ type: 'object', additionalProperties: values });
    const ir = await parseWithoutWarnings(
      doc({
        paths: {},
        components: {
          schemas: {
            Drawing: obj({
              shapes: arr(byRadius()),
              layers: map(obj({ marker: obj({ shapes: arr(byDiameter()) }) })),
            }),
          },
        },
      }),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      shapes: { kind: 'array', items: unionOf('CircleDrawingShape', 'SquareDrawingShape') },
      layers: { kind: 'map', valueType: model('DrawingLayer') },
    });
    expect(types['DrawingLayer']).toEqual({ marker: model('DrawingLayerMarker') });
    expect(types['DrawingLayerMarker']).toEqual({
      shapes: { kind: 'array', items: unionOf('CircleDrawingLayerMarkerShape', 'SquareDrawingLayerMarkerShape') },
    });
    expect(types['CircleDrawingShape']).toEqual({ ...kind('circle'), radius: num });
    expect(types['CircleDrawingLayerMarkerShape']).toEqual({ ...kind('circle'), diameter: num });
    expect(modelNames(ir)).toEqual([
      'CircleDrawingLayerMarkerShape',
      'CircleDrawingShape',
      'Drawing',
      'DrawingLayer',
      'DrawingLayerMarker',
      'SquareDrawingLayerMarkerShape',
      'SquareDrawingShape',
    ]);
    expectConsistent(ir, ['Drawing']);
  });

  it('qualifies only the title that differs: an identical Circle is still shared under its bare title', async () => {
    const ir = await parseWithoutWarnings(
      doc({ paths: {}, components: { schemas: { Drawing: nested(byRadius(), byArea()) } } }),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      shape: unionOf('Circle', 'SquareDrawingShape'),
      marker: model('DrawingMarker'),
    });
    expect(types['DrawingMarker']).toEqual({ shape: unionOf('Circle', 'SquareDrawingMarkerShape') });
    expect(types['Circle']).toEqual({ ...kind('circle'), radius: num });
    expect(types['SquareDrawingShape']).toEqual({ ...kind('square'), side: num });
    expect(types['SquareDrawingMarkerShape']).toEqual({ ...kind('square'), area: num });
    expect(modelNames(ir)).toEqual([
      'Circle',
      'Drawing',
      'DrawingMarker',
      'SquareDrawingMarkerShape',
      'SquareDrawingShape',
    ]);
    expectConsistent(ir, ['Drawing']);
  });

  it('shares one model when the two depths give the title the identical shape', async () => {
    const ir = await parseWithoutWarnings(
      doc({ paths: {}, components: { schemas: { Drawing: nested(byRadius(), byRadius()) } } }),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({ shape: unionOf('Circle', 'Square'), marker: model('DrawingMarker') });
    expect(types['DrawingMarker']).toEqual({ shape: unionOf('Circle', 'Square') });
    expect(modelNames(ir)).toEqual(['Circle', 'Drawing', 'DrawingMarker', 'Square']);
    expectConsistent(ir, ['Drawing']);
  });

  /** Every keyword holding a schema that the parser never types, each wrapping `schema` the way it takes one (#375). */
  const untypedKeywords: { keyword: string; under: (schema: SchemaObject) => SchemaObject }[] = [
    ...[
      'not',
      'if',
      'then',
      'else',
      'contains',
      'propertyNames',
      'additionalItems',
      'unevaluatedProperties',
      'unevaluatedItems',
    ].map((keyword) => ({ keyword, under: (schema: SchemaObject) => ({ [keyword]: schema }) })),
    { keyword: 'prefixItems', under: (schema) => ({ prefixItems: [schema] }) },
    ...['$defs', 'definitions', 'dependentSchemas'].map((keyword) => ({
      keyword,
      under: (schema: SchemaObject) => ({ [keyword]: { other: schema } }),
    })),
  ];

  it.each(untypedKeywords)(
    'a union under $keyword, which the parser never types, contests no title (#375)',
    async ({ under }) => {
      // The issue's response: `shape` beside a union of other shapes that
      // only the keyword holds. That union never becomes a model, so `shape`
      // keeps `Circle` and `Square` as it does without it, in a response root
      // and in the components root alike.
      const drawing = obj({ id: { type: 'string' }, shape: byRadius() }, under(obj({ other: byDiameter() })));
      for (const [spec, root] of [
        [
          doc(op('getDrawing', { responses: { '200': { description: 'ok', ...json(drawing) } } })),
          'GetDrawingResponse',
        ],
        [doc({ paths: {}, components: { schemas: { Drawing: drawing } } }), 'Drawing'],
      ] as const) {
        const ir = await parseWithoutWarnings(spec);
        const types = fieldTypesByModel(ir.models);
        expect(types[root]).toEqual({ id: { kind: 'primitive', type: 'string' }, shape: unionOf('Circle', 'Square') });
        expect(types['Circle']).toEqual({ ...kind('circle'), radius: num });
        expect(types['Square']).toEqual({ ...kind('square'), side: num });
        expect(modelNames(ir)).toEqual(['Circle', root, 'Square']);
        expectConsistent(ir, [root]);
      }
    },
  );

  /** A title-mapped union's TypeRef, its variants in `mapping` order (#373). */
  const mappedUnion = (mapping: Record<string, string>) => ({
    kind: 'union',
    compositionKind: 'oneOf',
    variants: Object.values(mapping).map(model),
    discriminator: { property: 'kind', mapping },
  });
  /** #373's union: two variants titled `Circle`, told apart by `kind` (`c1`, `c2`). */
  const circleTwice = (first: string, later: string): SchemaObject => ({
    oneOf: [
      obj({ kind: { const: 'c1' }, [first]: n }, { title: 'Circle' }),
      obj({ kind: { const: 'c2' }, [later]: n }, { title: 'Circle' }),
    ],
  });
  const triangle = (fields: Record<string, SchemaObject>): SchemaObject =>
    obj({ kind: { const: 'triangle' }, ...fields }, { title: 'Triangle' });

  it.each<{ label: string; spec: (drawing: SchemaObject) => Record<string, unknown>; root: string }>([
    {
      label: 'a component schema',
      spec: (drawing) => doc({ paths: {}, components: { schemas: { Drawing: drawing } } }),
      root: 'Drawing',
    },
    {
      label: 'a request body',
      spec: (drawing) =>
        doc({
          paths: {
            '/drawings': {
              post: {
                operationId: 'createDrawing',
                requestBody: json(drawing),
                responses: { '204': { description: 'ok' } },
              },
            },
          },
        }),
      root: 'CreateDrawingRequest',
    },
  ])('qualifies a later variant that repeats a contested title too, under $label (#373)', async ({ spec, root }) => {
    // The issue's `repeat.json`: `shape` and `marker.shape` each title two
    // variants `Circle`. Their first ones, `{ radius }` and `{ x }`, contest
    // the title, and the later ones carry it too, so all four take their
    // context-qualified names — the later ones used to keep the bare
    // `Circle`, one model for `{ diameter }` and `{ z }`.
    const ir = await parseWithoutWarnings(
      spec(
        obj({
          id: { type: 'string' },
          shape: circleTwice('radius', 'diameter'),
          marker: obj({ shape: circleTwice('x', 'z') }),
        }),
      ),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types[root]).toEqual({
      id: { kind: 'primitive', type: 'string' },
      shape: mappedUnion({ c1: `Circle${root}Shape`, c2: `${root}ShapeWithDiameter` }),
      marker: model(`${root}Marker`),
    });
    expect(types[`${root}Marker`]).toEqual({
      shape: mappedUnion({ c1: `Circle${root}MarkerShape`, c2: `${root}MarkerShapeWithZ` }),
    });
    expect(types[`Circle${root}Shape`]).toEqual({ ...kind('c1'), radius: num });
    expect(types[`${root}ShapeWithDiameter`]).toEqual({ ...kind('c2'), diameter: num });
    expect(types[`Circle${root}MarkerShape`]).toEqual({ ...kind('c1'), x: num });
    expect(types[`${root}MarkerShapeWithZ`]).toEqual({ ...kind('c2'), z: num });
    expect(modelNames(ir)).toEqual(
      [
        root,
        `${root}Marker`,
        `Circle${root}Shape`,
        `${root}ShapeWithDiameter`,
        `Circle${root}MarkerShape`,
        `${root}MarkerShapeWithZ`,
      ].sort(),
    );
    expectConsistent(ir, [root]);
  });

  it("qualifies a later variant among an array variant's items too, at both depths (#373)", async () => {
    // The issue's array case: at each depth `shape` is a `Circle | Square`
    // union beside an array of `Circle | Triangle`. The first `Circle`s,
    // `{ radius }` and `{ x }`, contest the title, so the items' `Circle`s are
    // qualified with them instead of both keeping the bare `Circle`, one model
    // for `{ diameter }` and `{ z }`. `Square` and `Triangle` are the same at
    // both depths, so they are kept and shared.
    const shapes = (first: string, later: string): SchemaObject => ({
      oneOf: [
        { oneOf: [circle({ [first]: n }), square({ side: n })] },
        { type: 'array', items: { oneOf: [circle({ [later]: n }), triangle({ base: n })] } },
      ],
    });
    const ir = await parseWithoutWarnings(
      doc({
        paths: {},
        components: {
          schemas: { Drawing: obj({ shape: shapes('radius', 'diameter'), marker: obj({ shape: shapes('x', 'z') }) }) },
        },
      }),
    );
    const shapeUnion = (head: string, items: string) => ({
      kind: 'union',
      compositionKind: 'oneOf',
      variants: [
        mappedUnion({ circle: head, square: 'Square' }),
        { kind: 'array', items: mappedUnion({ circle: items, triangle: 'Triangle' }) },
      ],
    });
    const types = fieldTypesByModel(ir.models);
    expect(types['Drawing']).toEqual({
      shape: shapeUnion('CircleDrawingShape', 'CircleDrawingShapeItem'),
      marker: model('DrawingMarker'),
    });
    expect(types['DrawingMarker']).toEqual({
      shape: shapeUnion('CircleDrawingMarkerShape', 'CircleDrawingMarkerShapeItem'),
    });
    expect(types['CircleDrawingShape']).toEqual({ ...kind('circle'), radius: num });
    expect(types['CircleDrawingShapeItem']).toEqual({ ...kind('circle'), diameter: num });
    expect(types['CircleDrawingMarkerShape']).toEqual({ ...kind('circle'), x: num });
    expect(types['CircleDrawingMarkerShapeItem']).toEqual({ ...kind('circle'), z: num });
    expect(modelNames(ir)).toEqual([
      'CircleDrawingMarkerShape',
      'CircleDrawingMarkerShapeItem',
      'CircleDrawingShape',
      'CircleDrawingShapeItem',
      'Drawing',
      'DrawingMarker',
      'Square',
      'Triangle',
    ]);
    expectConsistent(ir, ['Drawing']);
  });

  it('reads every component schema as one root, since their inline models are collected together', async () => {
    const ir = await parseWithoutWarnings(
      doc({
        paths: {},
        components: {
          schemas: {
            A: obj({ shape: byRadius() }),
            B: obj({ marker: obj({ shape: byDiameter() }) }),
          },
        },
      }),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['A']).toEqual({ shape: unionOf('CircleAShape', 'SquareAShape') });
    expect(types['BMarker']).toEqual({ shape: unionOf('CircleBMarkerShape', 'SquareBMarkerShape') });
    expect(types['CircleAShape']).toEqual({ ...kind('circle'), radius: num });
    expect(types['CircleBMarkerShape']).toEqual({ ...kind('circle'), diameter: num });
    expectConsistent(ir, ['A', 'B']);
  });

  it('contests a title between a named union component and a field union nested in another component', async () => {
    const ir = await parseWithoutWarnings(
      doc({
        paths: {},
        components: {
          schemas: {
            Shape: byRadius(),
            Drawing: obj({ marker: obj({ shape: byDiameter() }) }),
          },
        },
      }),
    );
    const shape = ir.models.find((m) => m.name === 'Shape')!;
    expect(shape.variants).toEqual([model('CircleShape'), model('SquareShape')]);
    expect(shape.discriminator).toEqual({
      property: 'kind',
      mapping: { circle: 'CircleShape', square: 'SquareShape' },
    });
    const types = fieldTypesByModel(ir.models);
    expect(types['DrawingMarker']).toEqual({ shape: unionOf('CircleDrawingMarkerShape', 'SquareDrawingMarkerShape') });
    expect(types['CircleShape']).toEqual({ ...kind('circle'), radius: num });
    expect(types['CircleDrawingMarkerShape']).toEqual({ ...kind('circle'), diameter: num });
    expect(ir.models.some((m) => m.name === 'Circle')).toBe(false);
  });

  it('leaves a title two roots give different shapes to the merge passes, as before', async () => {
    // A request body and a `default` body are separate roots: the body keeps
    // `Circle`, and the fallback's variants, nested below its top level where
    // no reservation reaches, are renamed under the fallback's root by the
    // shape registry (`materializeInlineSchema`), exactly as before.
    const ir = await parseWithoutWarnings(
      doc({
        paths: {
          '/drawings': {
            post: {
              operationId: 'createDrawing',
              requestBody: json(obj({ shape: byRadius() })),
              responses: {
                '204': { description: 'ok' },
                default: { description: 'err', ...json(obj({ shape: byDiameter() })) },
              },
            },
          },
        },
      }),
    );
    const types = fieldTypesByModel(ir.models);
    expect(types['CreateDrawingRequest']).toEqual({ shape: unionOf('Circle', 'Square') });
    expect(types['Circle']).toEqual({ ...kind('circle'), radius: num });
    expect(types['CreateDrawingDefaultResponse']).toEqual({
      shape: unionOf('CreateDrawingDefaultResponseCircle', 'CreateDrawingDefaultResponseSquare'),
    });
    expect(types['CreateDrawingDefaultResponseCircle']).toEqual({ ...kind('circle'), diameter: num });
    expectConsistent(ir, ['CreateDrawingRequest', 'CreateDrawingDefaultResponse']);
  });

  /** The issue's `allof.json` schema (#374): `Base` merged with an inline member whose `marker.shape` gives `Circle` and `Square` other shapes. */
  const mergedWithBase = (): SchemaObject => ({
    allOf: [{ $ref: '#/components/schemas/Base' }, obj({ marker: obj({ shape: byDiameter() }) })],
  });
  /** `body` beside the issue's `Base`, whose `shape` is the `{ radius }` and `{ side }` union. */
  const withBase = (body: Record<string, unknown>) =>
    doc({ ...body, components: { schemas: { Base: obj({ id: { type: 'string' }, shape: byRadius() }) } } });
  const str = { kind: 'primitive', type: 'string' };

  it("contests a title an inline response's `$ref` and inline `allOf` members give different shapes (#374)", async () => {
    // The issue's `allof.json`: the response merges `Base` with an inline
    // member into one model whose inline models come from both, so `Circle`
    // and `Square` are contested under the response root. Neither root saw
    // the clash before: both members kept the bare titles, and `marker.shape`
    // resolved to `Base`'s `{ radius }` and `{ side }`, with a warning.
    const ir = await parseWithoutWarnings(
      withBase(op('getDrawing', { responses: { '200': { description: 'ok', ...json(mergedWithBase()) } } })),
    );
    const types = fieldTypesByModel(ir.models);
    // The mark is on `Base`'s own variants, so they are qualified wherever
    // they appear, `Base` included.
    expect(types['Base']).toEqual({ id: str, shape: unionOf('CircleBaseShape', 'SquareBaseShape') });
    expect(types['GetDrawingResponse']).toEqual({
      id: str,
      shape: unionOf('CircleGetDrawingResponseShape', 'SquareGetDrawingResponseShape'),
      marker: model('GetDrawingResponseMarker'),
    });
    expect(types['GetDrawingResponseMarker']).toEqual({
      shape: unionOf('CircleGetDrawingResponseMarkerShape', 'SquareGetDrawingResponseMarkerShape'),
    });
    for (const owner of ['Base', 'GetDrawingResponse']) {
      expect(types[`Circle${owner}Shape`]).toEqual({ ...kind('circle'), radius: num });
      expect(types[`Square${owner}Shape`]).toEqual({ ...kind('square'), side: num });
    }
    expect(types['CircleGetDrawingResponseMarkerShape']).toEqual({ ...kind('circle'), diameter: num });
    expect(types['SquareGetDrawingResponseMarkerShape']).toEqual({ ...kind('square'), len: num });
    expect(modelNames(ir)).toEqual([
      'Base',
      'CircleBaseShape',
      'CircleGetDrawingResponseMarkerShape',
      'CircleGetDrawingResponseShape',
      'GetDrawingResponse',
      'GetDrawingResponseMarker',
      'SquareBaseShape',
      'SquareGetDrawingResponseMarkerShape',
      'SquareGetDrawingResponseShape',
    ]);
    expectConsistent(ir, ['Base']);
  });

  /** The fields of each model the union `field` of the model `owner` names, in order. */
  const variantFields = (ir: ApiSpec, owner: string, field: string): string[][] => {
    const fieldsOf = (name: string) => ir.models.find((m) => m.name === name)?.fields ?? [];
    const type = fieldsOf(owner).find((f) => f.name === field)?.type;
    if (type?.kind !== 'union') return [];
    return type.variants.map((variant) => fieldsOf(variant.kind === 'model' ? variant.name : '').map((f) => f.name));
  };

  it.each<{ label: string; body: Record<string, unknown>; merged: string }>([
    {
      label: 'a 2xx response',
      body: op('getDrawing', { responses: { '200': { description: 'ok', ...json(mergedWithBase()) } } }),
      merged: 'GetDrawingResponse',
    },
    {
      label: 'a default response',
      body: op('getDrawing', {
        responses: { '204': { description: 'ok' }, default: { description: 'err', ...json(mergedWithBase()) } },
      }),
      merged: 'GetDrawingDefaultResponse',
    },
    {
      label: 'an error response',
      body: op('getDrawing', {
        responses: { '204': { description: 'ok' }, '404': { description: 'gone', ...json(mergedWithBase()) } },
      }),
      merged: 'GetDrawingError404',
    },
    {
      label: 'a field of a default response',
      body: op('getDrawing', {
        responses: {
          '204': { description: 'ok' },
          default: { description: 'err', ...json(obj({ drawing: mergedWithBase() })) },
        },
      }),
      merged: 'GetDrawingDefaultResponseDrawing',
    },
    {
      label: 'a response header',
      body: op('getDrawing', {
        responses: { '204': { description: 'ok', headers: { 'X-Meta': { schema: mergedWithBase() } } } },
      }),
      merged: 'DrawingsXMeta',
    },
    {
      label: 'a query parameter',
      body: op('getDrawing', {
        parameters: [{ name: 'filter', in: 'query', content: { 'application/json': { schema: mergedWithBase() } } }],
        responses: { '204': { description: 'ok' } },
      }),
      merged: 'DrawingsFilter',
    },
    {
      label: 'a request body',
      body: {
        paths: {
          '/drawings': {
            post: {
              operationId: 'createDrawing',
              requestBody: json(mergedWithBase()),
              responses: { '204': { description: 'ok' } },
            },
          },
        },
      },
      merged: 'CreateDrawingRequest',
    },
    {
      label: 'a webhook payload',
      body: {
        paths: {},
        webhooks: {
          drawingCreated: {
            post: {
              operationId: 'drawingCreated',
              requestBody: json(mergedWithBase()),
              responses: { '204': { description: 'ok' } },
            },
          },
        },
      },
      merged: 'DrawingCreatedPayload',
    },
  ])("keeps both members' shapes of a title they contest under $label (#374)", async ({ body, merged }) => {
    // Wherever the issue's `allOf` is merged, `Base.shape` and the inline
    // `marker.shape` are one model's, so the title is contested there and
    // each union keeps its own shapes. Before, a response, a header or a
    // parameter pointed one of them at the other's models (a 2xx response
    // with a warning, the rest silently), and a request body or webhook
    // payload renamed the inline member's after the fact.
    const ir = await parseWithoutWarnings(withBase(body));
    const marker = fieldTypesByModel(ir.models)[merged]?.['marker'];
    expect(marker).toMatchObject({ kind: 'model' });
    expect(variantFields(ir, 'Base', 'shape')).toEqual([
      ['kind', 'radius'],
      ['kind', 'side'],
    ]);
    expect(variantFields(ir, merged, 'shape')).toEqual([
      ['kind', 'radius'],
      ['kind', 'side'],
    ]);
    expect(variantFields(ir, (marker as { name: string }).name, 'shape')).toEqual([
      ['kind', 'diameter'],
      ['kind', 'len'],
    ]);
    expectConsistent(ir, ['Base']);
  });

  it.each<{ label: string; body: (schema: SchemaObject) => Record<string, unknown>; root: string }>([
    {
      label: 'a 2xx response',
      body: (schema) => op('getDrawing', { responses: { '200': { description: 'ok', ...json(schema) } } }),
      root: 'GetDrawingResponse',
    },
    {
      label: 'a default response',
      body: (schema) =>
        op('getDrawing', {
          responses: { '204': { description: 'ok' }, default: { description: 'err', ...json(schema) } },
        }),
      root: 'GetDrawingDefaultResponse',
    },
    {
      label: 'a request body',
      body: (schema) => ({
        paths: {
          '/drawings': {
            post: {
              operationId: 'createDrawing',
              requestBody: json(schema),
              responses: { '204': { description: 'ok' } },
            },
          },
        },
      }),
      root: 'CreateDrawingRequest',
    },
  ])(
    'contests a title under a property both members declare, under $label (#374, Greptile)',
    async ({ body, root }) => {
      // `Base.meta` and the inline member's `meta` conjoin into one property of
      // the merged model, its own: `meta.shape` comes from `Base` and
      // `meta.marker.shape` from the inline member, and both are minted under
      // the root, so their titles are compared there.
      const ir = await parseWithoutWarnings(
        doc({
          ...body({
            allOf: [
              { $ref: '#/components/schemas/Base' },
              obj({ meta: obj({ marker: obj({ shape: byDiameter() }) }) }),
            ],
          }),
          components: { schemas: { Base: obj({ id: { type: 'string' }, meta: obj({ shape: byRadius() }) }) } },
        }),
      );
      /** The model the field `field` of the model `owner` references. */
      const modelOf = (owner: string, field: string): string => {
        const type = fieldTypesByModel(ir.models)[owner]?.[field];
        expect(type).toMatchObject({ kind: 'model' });
        return (type as { name: string }).name;
      };
      const meta = modelOf(root, 'meta');
      const marker = modelOf(meta, 'marker');
      for (const owner of ['BaseMeta', meta]) {
        expect(variantFields(ir, owner, 'shape')).toEqual([
          ['kind', 'radius'],
          ['kind', 'side'],
        ]);
      }
      expect(variantFields(ir, marker, 'shape')).toEqual([
        ['kind', 'diameter'],
        ['kind', 'len'],
      ]);
      expectConsistent(ir, ['Base']);
    },
  );

  it.each<{ label: string; member: SchemaObject }>([
    { label: "a `shape` the merge drops for `Base`'s", member: obj({ shape: byDiameter() }) },
    { label: 'a union whose variants the merge flattens into the model', member: byDiameter() },
  ])('keeps the bare titles for $label, which is no model (#374 review)', async ({ member }) => {
    // The merged model holds `Base.shape` alone: the inline member's union is
    // dropped (the first declaration types the property) or flattened into
    // the model's optional fields, so it is minted nowhere and contests
    // nothing, in a response as in a request body.
    const schema: SchemaObject = { allOf: [{ $ref: '#/components/schemas/Base' }, member] };
    for (const [body, root] of [
      [op('getDrawing', { responses: { '200': { description: 'ok', ...json(schema) } } }), 'GetDrawingResponse'],
      [
        {
          paths: {
            '/drawings': {
              post: {
                operationId: 'createDrawing',
                requestBody: json(schema),
                responses: { '204': { description: 'ok' } },
              },
            },
          },
        },
        'CreateDrawingRequest',
      ],
    ] as const) {
      const ir = await parseWithoutWarnings(withBase(body));
      const types = fieldTypesByModel(ir.models);
      expect(types['Base']).toEqual({ id: str, shape: unionOf('Circle', 'Square') });
      expect(types[root]).toMatchObject({ id: str, shape: unionOf('Circle', 'Square') });
      expect(types['Circle']).toEqual({ ...kind('circle'), radius: num });
      expect(types['Square']).toEqual({ ...kind('square'), side: num });
      expect(modelNames(ir)).toEqual(['Base', 'Circle', root, 'Square'].sort());
      expectConsistent(ir, ['Base']);
    }
  });

  describe('#531', () => {
    // The issue's `repro.json`: `Note`'s members declare `reply` as a `$ref`
    // back to `Note` and as an inline object, so every merge of `Note`
    // conjoins the two into an `allOf: [{ $ref: Note }, { … }]` of its own —
    // the response's merge among them, whose `reply` merges `Note` again.
    const s: SchemaObject = { type: 'string' };
    const bool: SchemaObject = { type: 'boolean' };
    const ref = (name: string): SchemaObject => ({ $ref: `#/components/schemas/${name}` });
    const note: SchemaObject = { allOf: [obj({ id: s, reply: ref('Note') }), obj({ reply: obj({ quoted: bool }) })] };
    /** `GET /notes/{id}` (`getNote`) returning `body`, beside `schemas`. */
    const withNote = (body: SchemaObject, schemas: Record<string, SchemaObject> = { Note: note }) =>
      doc({
        paths: {
          '/notes/{id}': {
            get: {
              operationId: 'getNote',
              parameters: [{ name: 'id', in: 'path', required: true, schema: s }],
              responses: { '200': { description: 'ok', ...json(body) } },
            },
          },
        },
        components: { schemas },
      });
    const merged: SchemaObject = { allOf: [ref('Note'), obj({ author: s })] };
    /** Each model as the issue prints it. */
    const summaries = (ir: ApiSpec): string[] =>
      ir.models.map(({ fields, name }) => `${name} {${fields.map((f) => f.name).join(', ')}}`);

    it("parses the issue's document to the models it had before #498, as an array response and in OAS 3.0 too", async () => {
      for (const openapi of ['3.1.0', '3.0.3']) {
        const spec = (body: SchemaObject) => ({ ...withNote(body), openapi });
        const ir = await parseWithoutWarnings(spec(merged));
        expect(summaries(ir), openapi).toEqual([
          'Note {id, reply}',
          'GetNoteResponse {id, reply, author}',
          'GetNoteResponseReply {id, reply, quoted}',
          'NoteReply {id, reply, quoted}',
        ]);
        // The response builds its own `reply`; the one inside that is `Note`'s.
        const types = fieldTypesByModel(ir.models);
        expect(types['GetNoteResponse']?.['reply']).toEqual(model('GetNoteResponseReply'));
        expect(types['GetNoteResponseReply']?.['reply']).toEqual(model('NoteReply'));
        expect(types['NoteReply']?.['reply']).toEqual(model('NoteReply'));
        expectConsistent(ir, ['Note']);
        // `oagen diff` of the document against itself reads no change.
        expect(diffSpecs(ir, await parseWithoutWarnings(spec(merged))).changes).toEqual([]);
        const list = await parseWithoutWarnings(spec({ type: 'array', items: merged }));
        expect(summaries(list), openapi).toEqual([
          'Note {id, reply}',
          'GetNoteItem {id, reply, author}',
          'NoteReply {id, reply, quoted}',
        ]);
        expectConsistent(list, ['Note']);
      }
    });

    it.each<{ label: string; schemas: (shape: SchemaObject) => Record<string, SchemaObject> }>([
      {
        label: "a `$ref` and an inline object (the issue's)",
        schemas: (shape) => ({ Note: { allOf: [obj({ id: s, reply: ref('Note') }), obj({ reply: obj({ shape }) })] } }),
      },
      {
        label: 'an inline object and a `$ref`',
        schemas: (shape) => ({ Note: { allOf: [obj({ id: s, reply: obj({ shape }) }), obj({ reply: ref('Note') })] } }),
      },
      {
        label: 'a `$ref` and two inline objects',
        schemas: (shape) => ({
          Note: {
            allOf: [
              obj({ id: s, reply: ref('Note') }),
              obj({ reply: obj({ quoted: bool }) }),
              obj({ reply: obj({ shape }) }),
            ],
          },
        }),
      },
      {
        label: 'two inline objects and a `$ref`',
        schemas: (shape) => ({
          Note: {
            allOf: [
              obj({ id: s, reply: obj({ quoted: bool }) }),
              obj({ reply: obj({ shape }) }),
              obj({ reply: ref('Note') }),
            ],
          },
        }),
      },
      {
        label: 'a bare `description`, a `$ref` and an inline object',
        schemas: (shape) => ({
          Note: {
            allOf: [
              obj({ id: s, reply: { description: 'The reply' } }),
              obj({ reply: ref('Note') }),
              obj({ reply: obj({ shape }) }),
            ],
          },
        }),
      },
      {
        label: 'arrays whose items are a `$ref` and an inline object',
        schemas: (shape) => ({
          Note: {
            allOf: [
              obj({ id: s, replies: { type: 'array', items: ref('Note') } }),
              obj({ replies: { type: 'array', items: obj({ shape }) } }),
            ],
          },
        }),
      },
      {
        label: 'a `$ref` to a component that conjoins one back, and an inline object',
        schemas: (shape) => ({
          Note: { allOf: [obj({ id: s, reply: ref('Other') }), obj({ reply: obj({ shape }) })] },
          Other: { allOf: [obj({ back: ref('Note') }), obj({ back: obj({ seen: bool }) })] },
        }),
      },
    ])(
      "reads `Note`'s conjoined reply once, declared as $label, its union compared with the root's",
      async ({ schemas }) => {
        // The response's model holds the reply's `shape` beside a `shape` of
        // its own: when the two give `Circle` and `Square` other shapes, the
        // titles are contested and each union is qualified where it is built;
        // when they give the same shapes, both keep the bare titles.
        const body: SchemaObject = { allOf: [ref('Note'), obj({ shape: byRadius() })] };
        const contested = await parseWithoutWarnings(withNote(body, schemas(byDiameter())));
        let types = fieldTypesByModel(contested.models);
        expect(types['GetNoteResponse']?.['shape']).toEqual(
          unionOf('CircleGetNoteResponseShape', 'SquareGetNoteResponseShape'),
        );
        expect(types['GetNoteResponseReply']?.['shape']).toEqual(
          unionOf('CircleGetNoteResponseReplyShape', 'SquareGetNoteResponseReplyShape'),
        );
        expect(types['CircleGetNoteResponseReplyShape']).toEqual({ ...kind('circle'), diameter: num });
        expectConsistent(contested, Object.keys(schemas(byDiameter())));
        const shared = await parseWithoutWarnings(withNote(body, schemas(byRadius())));
        types = fieldTypesByModel(shared.models);
        expect(types['GetNoteResponse']?.['shape']).toEqual(unionOf('Circle', 'Square'));
        expect(types['GetNoteResponseReply']?.['shape']).toEqual(unionOf('Circle', 'Square'));
        expectConsistent(shared, Object.keys(schemas(byRadius())));
      },
    );

    it('reads apart the conjunctions of distinct declarations: two merges of `Note` under one root, each adding its own reply', async () => {
      // `first.reply` and `second.reply` each conjoin `Note.reply` with an
      // inline object of their own: two conjunctions, each read with its union.
      const adding = (shape: SchemaObject): SchemaObject => ({ allOf: [ref('Note'), obj({ reply: obj({ shape }) })] });
      const ir = await parseWithoutWarnings(withNote(obj({ first: adding(byRadius()), second: adding(byDiameter()) })));
      const types = fieldTypesByModel(ir.models);
      for (const [owner, field] of [
        ['GetNoteResponseFirstReply', 'radius'],
        ['GetNoteResponseSecondReply', 'diameter'],
      ] as const) {
        expect(types[owner]?.['shape']).toEqual(unionOf(`Circle${owner}Shape`, `Square${owner}Shape`));
        expect(types[`Circle${owner}Shape`]).toEqual({ ...kind('circle'), [field]: num });
      }
      expectConsistent(ir, ['Note']);
    });
  });

  describe('markContestedTitles', () => {
    const variantsOf = (union: SchemaObject): SchemaObject[] => union.oneOf!;

    it('marks every variant of a title given two shapes under one root, and none of a title given one', () => {
      const top = byRadius();
      const inner = byArea();
      markContestedTitles({ components: { schemas: { Drawing: nested(top, inner) } } });
      // `Square` differs (side vs area); `Circle` is identical.
      expect(variantsOf(top).map(isContestedTitle)).toEqual([false, true]);
      expect(variantsOf(inner).map(isContestedTitle)).toEqual([false, true]);
    });

    it('reads the component schemas as one root and every other schema as its own', () => {
      const a = byRadius();
      const b = byDiameter();
      const body = byRadius();
      const fallback = byDiameter();
      markContestedTitles({
        paths: {
          '/d': {
            post: {
              requestBody: { content: { 'application/json': { schema: obj({ shape: body }) } } },
              responses: { default: { content: { 'application/json': { schema: obj({ shape: fallback }) } } } },
            },
          },
        },
        components: { schemas: { A: obj({ shape: a }), B: obj({ marker: obj({ shape: b }) }) } },
      });
      expect(variantsOf(a).map(isContestedTitle)).toEqual([true, true]);
      expect(variantsOf(b).map(isContestedTitle)).toEqual([true, true]);
      expect(variantsOf(body).map(isContestedTitle)).toEqual([false, false]);
      expect(variantsOf(fallback).map(isContestedTitle)).toEqual([false, false]);
    });

    it('follows schema keywords only: a property named `schema` is not a root, and `example` and `x-` are not walked', () => {
      const own = byRadius();
      const underProperty = byDiameter();
      const inExample = byDiameter();
      const inExtension = byDiameter();
      markContestedTitles({
        paths: {
          '/d': {
            get: {
              responses: {
                '200': {
                  content: {
                    'application/json': {
                      schema: obj({ shape: own, schema: obj({ shape: underProperty }) }),
                      example: { schema: obj({ shape: inExample }) },
                    },
                  },
                },
              },
              'x-extra': { schema: obj({ shape: inExtension }) },
            },
          },
        },
      });
      // `schema` under `properties` is part of the same root, so its union
      // contests the titles with `own`; the example's and the extension's do not.
      expect(variantsOf(own).map(isContestedTitle)).toEqual([true, true]);
      expect(variantsOf(underProperty).map(isContestedTitle)).toEqual([true, true]);
      expect(variantsOf(inExample).map(isContestedTitle)).toEqual([false, false]);
      expect(variantsOf(inExtension).map(isContestedTitle)).toEqual([false, false]);
    });

    /** Every keyword the parser types a schema through, each wrapping `schema` the way it takes one. */
    const typedKeywords: typeof untypedKeywords = [
      { keyword: 'properties', under: (schema) => obj({ marker: schema }) },
      { keyword: 'patternProperties', under: (schema) => ({ patternProperties: { '^m': schema } }) },
      { keyword: 'additionalProperties', under: (schema) => ({ additionalProperties: schema }) },
      { keyword: 'items', under: (schema) => ({ type: 'array', items: schema }) },
      { keyword: 'allOf', under: (schema) => ({ allOf: [schema] }) },
      { keyword: 'oneOf', under: (schema) => ({ oneOf: [schema, n] }) },
      { keyword: 'anyOf', under: (schema) => ({ anyOf: [schema, n] }) },
    ];

    it.each([
      ...typedKeywords.map((entry) => ({ ...entry, contested: true })),
      ...untypedKeywords.map((entry) => ({ ...entry, contested: false })),
    ])(
      'reads a union under $keyword only if the parser types a schema there: contested $contested (#375)',
      ({ under, contested }) => {
        // A union of other shapes beside `shape`, under the keyword: one the
        // parser never types never becomes a model, so it contests nothing.
        const top = byRadius();
        const inner = byDiameter();
        markContestedTitles({ components: { schemas: { Drawing: obj({ shape: top, holder: under(inner) }) } } });
        expect(variantsOf(top).map(isContestedTitle)).toEqual([contested, contested]);
        expect(variantsOf(inner).map(isContestedTitle)).toEqual([contested, contested]);
      },
    );

    it('does not descend into a `$ref`, and ignores a union that is not title-mapped', () => {
      const component = byRadius();
      const untitled: SchemaObject = {
        oneOf: [obj({ kind: { const: 'circle' }, diameter: n }), obj({ kind: { const: 'square' }, len: n })],
      };
      markContestedTitles({
        paths: {
          '/d': {
            get: {
              responses: {
                '200': {
                  content: {
                    'application/json': {
                      schema: obj({ shape: { $ref: '#/components/schemas/Shape' }, other: untitled }),
                    },
                  },
                },
              },
            },
          },
        },
        components: { schemas: { Shape: component } },
      });
      expect(variantsOf(component).map(isContestedTitle)).toEqual([false, false]);
      expect(variantsOf(untitled).map(isContestedTitle)).toEqual([false, false]);
    });

    const ref = (name: string): SchemaObject => ({ $ref: `#/components/schemas/${name}` });
    /** A response of `body`, `top` the `{ radius }` union a component holds and `inner` the body's `{ diameter }` one (#374). */
    type MergeCase = {
      label: string;
      body: (inner: SchemaObject) => SchemaObject;
      schemas: (top: SchemaObject) => Record<string, SchemaObject>;
    };
    const markResponse = ({ body, schemas }: MergeCase) => {
      const top = byRadius();
      const inner = byDiameter();
      markContestedTitles({
        paths: { '/d': { get: { responses: { '200': json(body(inner)) } } } },
        components: { schemas: schemas(top) },
      });
      return [variantsOf(top).map(isContestedTitle), variantsOf(inner).map(isContestedTitle)];
    };
    const marker = (inner: SchemaObject) => obj({ marker: obj({ shape: inner }) });
    const base = (top: SchemaObject) => ({ Base: obj({ id: { type: 'string' }, shape: top }) });

    it.each<MergeCase>([
      { label: 'a `$ref` member', body: (inner) => ({ allOf: [ref('Base'), marker(inner)] }), schemas: base },
      {
        label: "a `$ref` in the component's own `allOf` chain",
        body: (inner) => ({ allOf: [ref('Base'), marker(inner)] }),
        schemas: (top) => ({
          Base: { allOf: [ref('Root'), obj({ id: { type: 'string' } })] },
          Root: obj({ shape: top }),
        }),
      },
      {
        label: "a `$ref` under an inline member's own `allOf`",
        body: (inner) => ({ allOf: [{ allOf: [ref('Base')] }, marker(inner)] }),
        schemas: base,
      },
      {
        label: 'a nullable `$ref` member',
        body: (inner) => ({ allOf: [{ oneOf: [ref('Base'), { type: 'null' }] }, marker(inner)] }),
        schemas: base,
      },
      {
        label: '`properties` written beside a lone `$ref` member',
        body: (inner) => ({ allOf: [ref('Base')], properties: { marker: obj({ shape: inner }) } }),
        schemas: base,
      },
      {
        label: 'a property both members declare, conjoined (Greptile)',
        body: (inner) => ({ allOf: [ref('Base'), obj({ meta: marker(inner) })] }),
        schemas: (top) => ({ Base: obj({ meta: obj({ shape: top }) }) }),
      },
      {
        // The merge flattens a `$ref` variant's component in (#398), so
        // `Base.shape` is carried beside `marker.shape` here too.
        label: "a `$ref` under an inline member's variant",
        body: (inner) => ({ allOf: [marker(inner), { oneOf: [ref('Base'), obj({ other: n })] }] }),
        schemas: base,
      },
    ])('reads what a merged `allOf` inherits with the root, through $label (#374)', (merge) => {
      // The issue's `allof.json`: the response merges `Base` with an inline
      // member into one model, which carries `Base.shape` beside the inline
      // `marker.shape`, so the two are compared under the response root.
      expect(markResponse(merge)).toEqual([
        [true, true],
        [true, true],
      ]);
    });

    it.each<MergeCase>([
      {
        label: 'an `allOf` read as a plain reference',
        body: (inner) => obj({ base: { allOf: [ref('Base')] }, marker: obj({ shape: inner }) }),
        schemas: base,
      },
      {
        label: "a union component's variants",
        body: (inner) => ({ allOf: [ref('Base'), marker(inner)] }),
        schemas: (top) => ({ Base: top }),
      },
      {
        label: 'a declaration the merge drops for the first one (review)',
        body: (inner) => ({ allOf: [ref('Base'), obj({ shape: inner })] }),
        schemas: base,
      },
      {
        label: "a union whose variants the merge flattens into the model's fields (review)",
        body: (inner) => ({ allOf: [ref('Base'), inner] }),
        schemas: base,
      },
    ])('reads nothing the merge does not inherit: $label (#374)', (merge) => {
      // Each of these is left to its component's model, which the components
      // root reads (`mergeAllOfMembers`), so no title is contested here.
      expect(markResponse(merge)).toEqual([
        [false, false],
        [false, false],
      ]);
    });

    it('reads an inherited property once per root, so a chain of merges ends and stays linear (#374)', () => {
      // Each link merges the next one under three properties, so reading an
      // inherited property again wherever it is reached would take 3^29
      // walks; the last link's union is still compared with the response's.
      // A component that merges itself, and two that merge each other, end.
      const deepest = byRadius();
      const inner = byDiameter();
      const schemas: Record<string, SchemaObject> = { Link30: obj({ shape: deepest }) };
      for (let i = 29; i >= 1; i--) {
        const fields = ['l1', 'l2', 'l3'].map((f) => [f, { allOf: [ref(`Link${i + 1}`), obj({ [f]: n })] }]);
        schemas[`Link${i}`] = obj(Object.fromEntries(fields));
      }
      schemas['Node'] = obj({ child: { allOf: [ref('Node'), obj({ extra: n })] } });
      schemas['A'] = obj({ toB: { allOf: [ref('B'), obj({ x: n })] } });
      schemas['B'] = obj({ toA: { allOf: [ref('A'), obj({ y: n })] } });
      markContestedTitles({
        paths: {
          '/d': {
            get: { responses: { '200': json({ allOf: [ref('Link1'), ref('Node'), ref('A'), marker(inner)] }) } },
          },
        },
        components: { schemas },
      });
      expect(variantsOf(deepest).map(isContestedTitle)).toEqual([true, true]);
      expect(variantsOf(inner).map(isContestedTitle)).toEqual([true, true]);
    });

    it("replaces the previous document's marks", () => {
      const top = byRadius();
      markContestedTitles({ components: { schemas: { Drawing: nested(top, byDiameter()) } } });
      expect(variantsOf(top).map(isContestedTitle)).toEqual([true, true]);
      markContestedTitles(undefined);
      expect(variantsOf(top).map(isContestedTitle)).toEqual([false, false]);
    });

    it('reads a union object two roots share under each root, whichever root comes first (Greptile)', () => {
      // One union object as the request body's `shape` and the response's,
      // beside a deeper `marker.shape` of other shapes in the response only.
      // The response root contests the titles, so the shared variants are
      // marked — not hidden because the body root read the object first.
      for (const responseFirst of [false, true]) {
        const shared = byRadius();
        const deeper = byDiameter();
        const requestBody = { content: { 'application/json': { schema: obj({ shape: shared }) } } };
        const responses = {
          '200': {
            content: { 'application/json': { schema: obj({ shape: shared, marker: obj({ shape: deeper }) }) } },
          },
        };
        markContestedTitles({
          paths: { '/d': { post: responseFirst ? { responses, requestBody } : { requestBody, responses } } },
        });
        expect(variantsOf(shared).map(isContestedTitle)).toEqual([true, true]);
        expect(variantsOf(deeper).map(isContestedTitle)).toEqual([true, true]);
      }
    });

    it('a shared union object no root contests stays uncontested', () => {
      const shared = byRadius();
      const alike = byRadius();
      markContestedTitles({
        paths: {
          '/d': {
            post: {
              requestBody: { content: { 'application/json': { schema: obj({ shape: shared }) } } },
              responses: {
                '200': {
                  content: {
                    'application/json': { schema: obj({ shape: shared, marker: obj({ shape: alike }) }) },
                  },
                },
              },
            },
          },
        },
      });
      expect(variantsOf(shared).map(isContestedTitle)).toEqual([false, false]);
      expect(variantsOf(alike).map(isContestedTitle)).toEqual([false, false]);
    });

    it('reads a union object one root reuses under another claim group against that group (Greptile)', () => {
      // `shape` nests two unions giving `Circle` two shapes: the second's is
      // skipped there, since the first already claimed the title for the
      // group. The second union object is reused under `wrapper.marker`,
      // where it starts a group of its own and keeps `Circle` — so the two
      // shapes meet under one root, and both are contested, whichever
      // property the walk reaches the shared object from first.
      for (const markerFirst of [false, true]) {
        const first = byRadius();
        const second = byDiameter();
        const shape: SchemaObject = { oneOf: [first, second] };
        const wrapper = obj({ marker: second });
        markContestedTitles({
          components: { schemas: { Holder: obj(markerFirst ? { wrapper, shape } : { shape, wrapper }) } },
        });
        expect(variantsOf(first).map(isContestedTitle)).toEqual([true, true]);
        expect(variantsOf(second).map(isContestedTitle)).toEqual([true, true]);
      }
    });

    it('reads a union object reused under another group of the same shape once per group, uncontested', () => {
      const first = byRadius();
      const second = byRadius();
      const shape: SchemaObject = { oneOf: [first, second] };
      markContestedTitles({
        components: { schemas: { Holder: obj({ shape, wrapper: obj({ marker: second }) }) } },
      });
      expect(variantsOf(first).map(isContestedTitle)).toEqual([false, false]);
      expect(variantsOf(second).map(isContestedTitle)).toEqual([false, false]);
    });

    it('ends on a schema that refers back to itself through a property', () => {
      const node: SchemaObject = obj({ shape: byRadius() });
      (node.properties as Record<string, SchemaObject>)['child'] = node;
      markContestedTitles({ components: { schemas: { Node: node } } });
      expect(variantsOf(node.properties!['shape'] as SchemaObject).map(isContestedTitle)).toEqual([false, false]);
    });

    it('reads only the first variant of a union to carry a title: a later one never keeps it anyway', () => {
      // One union giving `Circle` two shapes: the second falls back through
      // `emitted` whatever the document holds, so it claims nothing and the
      // first keeps `Circle` — the rule `nameInlineVariantEntries` has always
      // applied within a union.
      const twice: SchemaObject = { oneOf: [circle({ radius: n }), circle({ diameter: n })] };
      markContestedTitles({ components: { schemas: { Drawing: obj({ shape: twice }) } } });
      expect(variantsOf(twice).map(isContestedTitle)).toEqual([false, false]);
      // A second union whose `Circle` has the later variant's shape contests
      // the first variant's. The later one carries the contested title, so it
      // is marked with the first and does not keep `Circle` either (#373).
      const other = byDiameter();
      markContestedTitles({
        components: { schemas: { Drawing: obj({ shape: twice, marker: obj({ shape: other }) }) } },
      });
      expect(variantsOf(twice).map(isContestedTitle)).toEqual([true, true]);
      expect(variantsOf(other).map(isContestedTitle)).toEqual([true, false]);
    });

    it("reads one claim set across a union's nested unions, array items and map values, which its own reservations order", () => {
      // Two nested unions under one outer union give `Circle` two shapes:
      // `nonObjectVariantContexts` reserves the earlier kept title for the
      // later variant, so the later one claims nothing here and the earlier
      // keeps `Circle` (the base's `(A | B) | (AHolderShape | C)` rule). The
      // same through an array variant's items, a map variant's values and a
      // lone `allOf` member; a nested union under an object variant's
      // property is a group of its own.
      const first = byRadius();
      const later = byDiameter();
      const inItems = byDiameter();
      const inValues = byDiameter();
      const inAllOf = byDiameter();
      const underProperty = byDiameter();
      markContestedTitles({
        components: {
          schemas: {
            Holder: obj({
              shape: {
                oneOf: [
                  obj({ message: n }),
                  first,
                  later,
                  { type: 'array', items: inItems },
                  { type: 'object', additionalProperties: inValues },
                  { allOf: [inAllOf] },
                  obj({ nested: underProperty }),
                ],
              },
            }),
          },
        },
      });
      expect(variantsOf(first).map(isContestedTitle)).toEqual([true, true]);
      expect(variantsOf(underProperty).map(isContestedTitle)).toEqual([true, true]);
      // The group's later variants claim nothing, but they carry the contested
      // titles, so they are marked with the first one (#373).
      for (const union of [later, inItems, inValues, inAllOf]) {
        expect(variantsOf(union).map(isContestedTitle)).toEqual([true, true]);
      }
      // Without the property's union, nothing contests the group's claim.
      const alone = byRadius();
      const alongside = byDiameter();
      markContestedTitles({
        components: { schemas: { Holder: obj({ shape: { oneOf: [obj({ message: n }), alone, alongside] } }) } },
      });
      expect(variantsOf(alone).map(isContestedTitle)).toEqual([false, false]);
      expect(variantsOf(alongside).map(isContestedTitle)).toEqual([false, false]);
    });

    it('marks a later variant that repeats a contested title in its union too (#373)', () => {
      // The issue's `repeat.json`: each union's first `Circle`, `{ radius }`
      // and `{ x }`, claims the title and contests it. The later ones claim
      // nothing but carry the title, so they are marked with the first ones;
      // unmarked, both would keep the bare `Circle` once the first ones are
      // qualified.
      const top = circleTwice('radius', 'diameter');
      const inner = circleTwice('x', 'z');
      markContestedTitles({ components: { schemas: { Drawing: nested(top, inner) } } });
      expect(variantsOf(top).map(isContestedTitle)).toEqual([true, true]);
      expect(variantsOf(inner).map(isContestedTitle)).toEqual([true, true]);
    });

    it.each<{ label: string; holding: (union: SchemaObject) => SchemaObject }>([
      { label: 'a nested union', holding: (union) => union },
      { label: "an array variant's items", holding: (union) => ({ type: 'array', items: union }) },
      { label: "a map variant's values", holding: (union) => ({ type: 'object', additionalProperties: union }) },
      {
        label: "a map variant's pattern values",
        holding: (union) => ({ type: 'object', patternProperties: { '^s': union } }),
      },
      { label: 'a lone `allOf` member', holding: (union) => ({ allOf: [union] }) },
    ])(
      'marks a later `Circle` in $label of a contested group too, and reads no claim from it (#373)',
      ({ holding }) => {
        // A `Circle | Square` union beside the holder of a later
        // `Circle | Triangle`, all in one claim group.
        const group = (first: string, later: string) => {
          const head: SchemaObject = { oneOf: [circle({ [first]: n }), square({ side: n })] };
          const tail: SchemaObject = { oneOf: [circle({ [later]: n }), triangle({ base: n })] };
          return { head, tail, union: { oneOf: [head, holding(tail)] } };
        };
        // Alone, the later `Circle` is no claim, so its other shape contests nothing.
        const alone = group('radius', 'diameter');
        markContestedTitles({ components: { schemas: { Drawing: obj({ shape: alone.union }) } } });
        expect(variantsOf(alone.head).map(isContestedTitle)).toEqual([false, false]);
        expect(variantsOf(alone.tail).map(isContestedTitle)).toEqual([false, false]);
        // At two depths whose first `Circle`s differ, the title is contested,
        // and each group's later `Circle` is marked with its first.
        const top = group('radius', 'diameter');
        const deeper = group('x', 'z');
        markContestedTitles({ components: { schemas: { Drawing: nested(top.union, deeper.union) } } });
        for (const { head, tail } of [top, deeper]) {
          expect(variantsOf(head).map(isContestedTitle)).toEqual([true, false]);
          expect(variantsOf(tail).map(isContestedTitle)).toEqual([true, false]);
        }
      },
    );

    it('ends on a schema that refers back to itself, within a root and across the document', () => {
      // A root whose property is the root itself, with a conflict further
      // down; a component that contains itself; a path item whose
      // operation's callback leads back to the path item; and an encoding
      // header whose content leads back to the media type it sits in.
      const top = byRadius();
      const inner = byDiameter();
      const root = obj({ shape: top, marker: obj({ shape: inner }) });
      root.properties!['self'] = root;
      const node: SchemaObject = obj({ shape: byRadius() });
      node.properties!['child'] = node;
      const mediaType: Record<string, unknown> = { schema: root, encoding: { part: { headers: {} } } };
      (mediaType['encoding'] as Record<string, Record<string, Record<string, unknown>>>)['part']!['headers']![
        'x-loop'
      ] = { content: { 'application/json': mediaType } };
      const pathItem: Record<string, unknown> = {
        get: { responses: { '200': { content: { 'application/json': mediaType } } }, callbacks: { back: {} } },
      };
      ((pathItem['get'] as Record<string, unknown>)['callbacks'] as Record<string, Record<string, unknown>>)['back']![
        '{$request.body#/url}'
      ] = pathItem;
      const document = {
        paths: { '/d': pathItem },
        components: { schemas: { Node: node }, pathItems: { loop: pathItem } },
      };
      markContestedTitles(document);
      expect(variantsOf(top).map(isContestedTitle)).toEqual([true, true]);
      expect(variantsOf(inner).map(isContestedTitle)).toEqual([true, true]);
      expect(variantsOf(node.properties!['shape']!).map(isContestedTitle)).toEqual([false, false]);
    });

    // A `components` entry is read where a site that is read references it
    // (#670), so each one below is referenced from `paths`; without that
    // reference nothing reads it (the test after this one).
    const named: Array<{ label: string; document: (schema: SchemaObject) => Record<string, unknown> }> = [
      {
        label: 'a response header named `x-meta`',
        document: (schema) => ({
          paths: { '/d': { get: { responses: { '200': { headers: { 'x-meta': { schema } } } } } } },
        }),
      },
      {
        label: 'a path `/x-ray`',
        document: (schema) => ({
          paths: { '/x-ray': { get: { responses: { '200': { content: { 'application/json': { schema } } } } } } },
        }),
      },
      {
        label: 'a media type named `x-custom/json`',
        document: (schema) => ({
          paths: { '/d': { get: { responses: { '200': { content: { 'x-custom/json': { schema } } } } } } },
        }),
      },
      {
        label: 'a request body media type named `x-custom/json`',
        document: (schema) => ({
          paths: { '/d': { post: { requestBody: { content: { 'x-custom/json': { schema } } } } } },
        }),
      },
      {
        label: 'a parameter named `x-id`, through its `schema` and its `content`',
        document: (schema) => ({
          paths: {
            '/d': {
              parameters: [{ name: 'x-id', in: 'query', schema }],
              get: { parameters: [{ name: 'x-filter', in: 'query', content: { 'x-custom/json': { schema } } }] },
            },
          },
        }),
      },
      {
        label: 'a webhook named `x-event` (#421)',
        document: (schema) => ({
          webhooks: { 'x-event': { post: { requestBody: { content: { 'application/json': { schema } } } } } },
        }),
      },
      {
        label: 'a `components.responses` entry named `x-resp`',
        document: (schema) => ({
          paths: { '/d': { get: { responses: { '200': { $ref: '#/components/responses/x-resp' } } } } },
          components: { responses: { 'x-resp': { content: { 'application/json': { schema } } } } },
        }),
      },
      {
        label: 'a `components.parameters` entry named `x-param`',
        document: (schema) => ({
          paths: { '/d': { get: { parameters: [{ $ref: '#/components/parameters/x-param' }] } } },
          components: { parameters: { 'x-param': { name: 'p', in: 'query', schema } } },
        }),
      },
      {
        label: 'a `components.requestBodies` entry named `x-body`',
        document: (schema) => ({
          paths: { '/d': { post: { requestBody: { $ref: '#/components/requestBodies/x-body' } } } },
          components: { requestBodies: { 'x-body': { content: { 'application/json': { schema } } } } },
        }),
      },
      {
        label: 'a `components.headers` entry named `x-hdr`',
        document: (schema) => ({
          paths: {
            '/d': { get: { responses: { '200': { headers: { 'X-Hdr': { $ref: '#/components/headers/x-hdr' } } } } } },
          },
          components: { headers: { 'x-hdr': { schema } } },
        }),
      },
      {
        label: 'a `components.pathItems` entry named `x-item`',
        document: (schema) => ({
          paths: { '/d': { $ref: '#/components/pathItems/x-item' } },
          components: {
            pathItems: { 'x-item': { get: { responses: { '200': { content: { 'application/json': { schema } } } } } } },
          },
        }),
      },
      {
        label: 'an operation callback named `x-cb`',
        document: (schema) => ({
          paths: {
            '/d': {
              get: {
                callbacks: {
                  'x-cb': {
                    '{$request.body#/url}': { post: { requestBody: { content: { 'application/json': { schema } } } } },
                  },
                },
              },
            },
          },
        }),
      },
      {
        label: 'a `components.callbacks` entry named `x-cb`',
        document: (schema) => ({
          paths: { '/d': { get: { callbacks: { cb: { $ref: '#/components/callbacks/x-cb' } } } } },
          components: {
            callbacks: {
              'x-cb': {
                '{$request.body#/url}': { post: { requestBody: { content: { 'application/json': { schema } } } } },
              },
            },
          },
        }),
      },
      {
        // The body's own schema is read; the Encoding Object beside it never
        // is (#670, the second test below).
        label: 'a multipart property named `x-part` beside an encoding entry named `x-part`',
        document: (schema) => ({
          paths: {
            '/d': {
              post: {
                requestBody: {
                  content: {
                    'multipart/form-data': {
                      schema: { type: 'object', properties: { 'x-part': schema } },
                      encoding: { 'x-part': { headers: { 'x-hdr': { schema: { type: 'string' } } } } },
                    },
                  },
                },
              },
            },
          },
        }),
      },
    ];
    it.each(named)('reads a name that starts with `x-` as a name: $label (Greptile round 2)', ({ document }) => {
      const top = byRadius();
      const inner = byDiameter();
      markContestedTitles(document(nested(top, inner)));
      expect(variantsOf(top).map(isContestedTitle)).toEqual([true, true]);
      expect(variantsOf(inner).map(isContestedTitle)).toEqual([true, true]);
    });

    it.each(named.filter(({ label }) => label.startsWith('a `components.')))(
      'reads no `components` entry that nothing references, whatever its name: $label (#670)',
      ({ document }) => {
        // The same entries with no site referencing them, as the cases above
        // were written before #670: no reader reads one, so the walker
        // reaches none and its unions contest nothing. (A
        // `components/responses` body is still read for the names it
        // reserves wherever the operation pass runs — a document with
        // `paths` — and is a root there: `test/parser/schema-sites.test.ts`.)
        const top = byRadius();
        const inner = byDiameter();
        const { paths: _paths, ...unreferenced } = document(nested(top, inner));
        expect(Object.keys(unreferenced)).toEqual(['components']);
        markContestedTitles(unreferenced);
        expect(variantsOf(top).map(isContestedTitle)).toEqual([false, false]);
        expect(variantsOf(inner).map(isContestedTitle)).toEqual([false, false]);
      },
    );

    it('reads no header of an Encoding Object, which no reader reads: an encoding property named `x-part` with a header named `x-hdr` (#670)', () => {
      // The document the table above held before #670, asserted `[true,
      // true]` then: `encoding` is on no reader's path, so its headers are no
      // site, whatever the names.
      const top = byRadius();
      const inner = byDiameter();
      markContestedTitles({
        paths: {
          '/d': {
            post: {
              requestBody: {
                content: {
                  'multipart/form-data': {
                    schema: { type: 'object' },
                    encoding: { 'x-part': { headers: { 'x-hdr': { schema: nested(top, inner) } } } },
                  },
                },
              },
            },
          },
        },
      });
      expect(variantsOf(top).map(isContestedTitle)).toEqual([false, false]);
      expect(variantsOf(inner).map(isContestedTitle)).toEqual([false, false]);
    });

    it('reads a property named `x-id` and a component named `x-thing` as names, in the components root', () => {
      const top = byRadius();
      const inner = byDiameter();
      markContestedTitles({
        components: { schemas: { Drawing: obj({ 'x-id': obj({ shape: top }) }), 'x-thing': obj({ shape: inner }) } },
      });
      expect(variantsOf(top).map(isContestedTitle)).toEqual([true, true]);
      expect(variantsOf(inner).map(isContestedTitle)).toEqual([true, true]);
    });

    it('steps over an `x-` key in the Paths Object, a Responses Object and a Callback Object, where it is an extension (#350), and reads one in the `webhooks` map as a webhook (#421)', () => {
      // A contested pair under each extension: marked only if the extension
      // is read. The path, webhook, status-code and expression entries beside
      // them are. A `paths` key starting with `x-` is an extension by the
      // specification, which `extractOperations` steps over, so the walker
      // steps over it too, whatever its value — even one shaped like a path
      // item. The `webhooks` map takes no extensions: an `x-` key there is a
      // webhook, which `extractWebhooks` reads, so the walker reads it too.
      const read = [byRadius(), byDiameter()] as const;
      const inResponsesExtension = [byRadius(), byDiameter()] as const;
      const inCallbackExtension = [byRadius(), byDiameter()] as const;
      const underCallback = [byRadius(), byDiameter()] as const;
      const inPathsExtension = [byRadius(), byDiameter()] as const;
      const underWebhook = [byRadius(), byDiameter()] as const;
      const underXWebhook = [byRadius(), byDiameter()] as const;
      const body = (pair: readonly [SchemaObject, SchemaObject]) => ({
        content: { 'application/json': { schema: nested(pair[0], pair[1]) } },
      });
      markContestedTitles({
        paths: {
          'x-internal': true,
          '/d': {
            get: {
              responses: { '200': body(read), 'x-ext': body(inResponsesExtension) },
              callbacks: {
                cb: {
                  'x-ext': { post: { requestBody: body(inCallbackExtension) } },
                  '{$request.body#/url}': { post: { requestBody: body(underCallback) } },
                },
              },
            },
          },
          'x-path': { get: { responses: { '200': body(inPathsExtension) } } },
        },
        webhooks: {
          'x-note': 'text',
          petAdopted: { post: { requestBody: body(underWebhook) } },
          'x-event': { post: { requestBody: body(underXWebhook) } },
        },
      });
      for (const union of [...read, ...underCallback, ...underWebhook, ...underXWebhook]) {
        expect(variantsOf(union).map(isContestedTitle)).toEqual([true, true]);
      }
      for (const union of [...inResponsesExtension, ...inCallbackExtension, ...inPathsExtension]) {
        expect(variantsOf(union).map(isContestedTitle)).toEqual([false, false]);
      }
    });
  });

  it('qualifies a union object `transformSpec` shares between a request body and a response (Greptile)', async () => {
    const spec = doc({
      paths: {
        '/drawings': {
          post: {
            operationId: 'createDrawing',
            requestBody: json(obj({ shape: byRadius() })),
            responses: { '200': { description: 'ok', ...json(nested(byRadius(), byDiameter())) } },
          },
        },
      },
    });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-inline-models-'));
    const specFile = path.join(tmpDir, 'spec.json');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await fs.writeFile(specFile, JSON.stringify(spec), 'utf-8');
      const ir = await parseSpec(specFile, {
        collapseErrorBodies: false,
        transformSpec: (document) => {
          // The response's `shape` becomes the very object the body's is.
          type Node = Record<string, unknown>;
          const operation = ((document['paths'] as Node)['/drawings'] as Node)['post'] as Node;
          const schemaOf = (owner: Node): SchemaObject =>
            ((owner['content'] as Node)['application/json'] as Node)['schema'] as SchemaObject;
          const body = schemaOf(operation['requestBody'] as Node);
          const response = schemaOf((operation['responses'] as Node)['200'] as Node);
          response.properties!['shape'] = body.properties!['shape'];
          return document;
        },
      });
      expect(warnSpy).not.toHaveBeenCalled();
      const types = fieldTypesByModel(ir.models);
      // Contested in the response root, so the shared union is qualified
      // under both roots; the deeper union is qualified with it.
      expect(types['CreateDrawingRequest']).toEqual({
        shape: unionOf('CircleCreateDrawingRequestShape', 'SquareCreateDrawingRequestShape'),
      });
      expect(types['CreateDrawingResponse']).toEqual({
        shape: unionOf('CircleCreateDrawingResponseShape', 'SquareCreateDrawingResponseShape'),
        marker: model('CreateDrawingResponseMarker'),
      });
      expect(types['CreateDrawingResponseMarker']).toEqual({
        shape: unionOf('CircleCreateDrawingResponseMarkerShape', 'SquareCreateDrawingResponseMarkerShape'),
      });
      expect(types['CircleCreateDrawingRequestShape']).toEqual({ ...kind('circle'), radius: num });
      expect(types['CircleCreateDrawingResponseShape']).toEqual({ ...kind('circle'), radius: num });
      expect(types['CircleCreateDrawingResponseMarkerShape']).toEqual({ ...kind('circle'), diameter: num });
      expect(ir.models.some((m) => m.name === 'Circle' || m.name === 'Square')).toBe(false);
      expectConsistent(ir, ['CreateDrawingRequest', 'CreateDrawingResponse']);
    } finally {
      warnSpy.mockRestore();
      await fs.rm(tmpDir, { recursive: true });
    }
  });

  describe('the extractor never drops a variant of another shape silently', () => {
    it('shares the model when the name is already taken by the identical shape, without a warning', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const results: Model[] = [];
        extractInlineModelsFromProperties({ properties: { shape: byRadius() } }, results, 'Drawing');
        extractInlineModelsFromProperties({ properties: { shape: byRadius() } }, results, 'Marker');
        expect(results.map((m) => m.name)).toEqual(['Circle', 'Square']);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('keeps the first model and warns when the name is already taken by another shape', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const results: Model[] = [];
        extractInlineModelsFromProperties({ properties: { shape: byRadius() } }, results, 'Drawing');
        extractInlineModelsFromProperties({ properties: { shape: byDiameter() } }, results, 'Marker');
        expect(results.map((m) => m.name)).toEqual(['Circle', 'Square']);
        expect(results[0]!.fields.map((f) => f.name)).toEqual(['kind', 'radius']);
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          '[oagen] Warning: Inline model "Circle" is minted twice with different shapes under Marker (fields: kind, radius | kind, diameter) — keeping the first; the second union\'s reference resolves to it',
          '[oagen] Warning: Inline model "Square" is minted twice with different shapes under Marker (fields: kind, side | kind, len) — keeping the first; the second union\'s reference resolves to it',
        ]);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('warns when the name is taken by an ordinary model of another shape', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const results: Model[] = [{ name: 'Circle', description: undefined, fields: [] }];
        extractInlineModelsFromProperties({ properties: { shape: byRadius() } }, results, 'Drawing');
        expect(results.map((m) => m.name)).toEqual(['Circle', 'Square']);
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          '[oagen] Warning: Inline model "Circle" is minted twice with different shapes under Drawing (fields: (no fields) | kind, radius) — keeping the first; the second union\'s reference resolves to it',
        ]);
      } finally {
        warnSpy.mockRestore();
      }
    });

    // An ordinary object `Drawing.circle` and a variant titled `Drawing circle`
    // under `Drawing.marker.shape` both name `DrawingCircle` (Greptile round 3).
    const circleObject = (fields: Record<string, SchemaObject>): SchemaObject =>
      obj({ kind: { const: 'circle' }, ...fields });
    const titledDrawingCircle = (fields: Record<string, SchemaObject>): SchemaObject => ({
      oneOf: [obj({ kind: { const: 'circle' }, ...fields }, { title: 'Drawing circle' }), square({ side: n })],
    });

    it('shares an ordinary model of the identical shape silently, however it was built (Greptile round 3)', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const results: Model[] = [];
        extractInlineModelsFromProperties({ properties: { circle: circleObject({ radius: n }) } }, results, 'Drawing');
        extractInlineModelsFromProperties(
          { properties: { marker: obj({ shape: titledDrawingCircle({ radius: n }) }) } },
          results,
          'Drawing',
        );
        expect(results.map((m) => m.name)).toEqual(['DrawingCircle', 'DrawingMarker', 'Square']);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('through parseSpec: one `DrawingCircle` and no warning for the identical shape, in either order', async () => {
      for (const properties of [
        { circle: circleObject({ radius: n }), marker: obj({ shape: titledDrawingCircle({ radius: n }) }) },
        { marker: obj({ shape: titledDrawingCircle({ radius: n }) }), circle: circleObject({ radius: n }) },
      ]) {
        const ir = await parseWithoutWarnings(
          doc({ paths: {}, components: { schemas: { Drawing: obj(properties) } } }),
        );
        const types = fieldTypesByModel(ir.models);
        expect(types['Drawing']).toEqual({ circle: model('DrawingCircle'), marker: model('DrawingMarker') });
        expect(types['DrawingMarker']).toEqual({ shape: unionOf('DrawingCircle', 'Square') });
        expect(types['DrawingCircle']).toEqual({ ...kind('circle'), radius: num });
        expect(modelNames(ir)).toEqual(['Drawing', 'DrawingCircle', 'DrawingMarker', 'Square']);
        expectConsistent(ir, ['Drawing']);
      }
    });

    it('through parseSpec: the warning, and the first model kept, when the ordinary shape differs', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const ir = await parseTempSpec(
          doc({
            paths: {},
            components: {
              schemas: {
                Drawing: obj({
                  circle: circleObject({ radius: n }),
                  marker: obj({ shape: titledDrawingCircle({ diameter: n }) }),
                }),
              },
            },
          }),
        );
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          '[oagen] Warning: Inline model "DrawingCircle" is minted twice with different shapes under DrawingMarker (fields: kind, radius | kind, diameter) — keeping the first; the second union\'s reference resolves to it',
        ]);
        const types = fieldTypesByModel(ir.models);
        expect(types['DrawingCircle']).toEqual({ ...kind('circle'), radius: num });
        expect(types['DrawingMarker']).toEqual({ shape: unionOf('DrawingCircle', 'Square') });
        expect(modelNames(ir)).toEqual(['Drawing', 'DrawingCircle', 'DrawingMarker', 'Square']);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('through parseSpec: the warning names the nested model that differs when the parents agree (Greptile)', async () => {
      // Both parents are `{ kind, detail }` and both reference
      // `DrawingCircleDetail`, so their own fingerprints agree; the detail is
      // `{ radius }` under the ordinary object and `{ diameter }` under the
      // variant, which the comparison reads through the nested models.
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const ir = await parseTempSpec(
          doc({
            paths: {},
            components: {
              schemas: {
                Drawing: obj({
                  circle: circleObject({ detail: obj({ radius: n }) }),
                  marker: obj({ shape: titledDrawingCircle({ detail: obj({ diameter: n }) }) }),
                }),
              },
            },
          }),
        );
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          '[oagen] Warning: Inline model "DrawingCircle" is minted twice with different shapes under DrawingMarker (fields: kind, detail | kind, detail; nested models differ: DrawingCircleDetail) — keeping the first; the second union\'s reference resolves to it',
        ]);
        const types = fieldTypesByModel(ir.models);
        expect(types['DrawingCircle']).toEqual({ ...kind('circle'), detail: model('DrawingCircleDetail') });
        expect(types['DrawingCircleDetail']).toEqual({ radius: num });
        expect(types['DrawingMarker']).toEqual({ shape: unionOf('DrawingCircle', 'Square') });
        expect(modelNames(ir)).toEqual(['Drawing', 'DrawingCircle', 'DrawingCircleDetail', 'DrawingMarker', 'Square']);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('through parseSpec: no warning when the nested models agree too', async () => {
      const ir = await parseWithoutWarnings(
        doc({
          paths: {},
          components: {
            schemas: {
              Drawing: obj({
                circle: circleObject({ detail: obj({ radius: n }) }),
                marker: obj({ shape: titledDrawingCircle({ detail: obj({ radius: n }) }) }),
              }),
            },
          },
        }),
      );
      expect(modelNames(ir)).toEqual(['Drawing', 'DrawingCircle', 'DrawingCircleDetail', 'DrawingMarker', 'Square']);
      expectConsistent(ir, ['Drawing']);
    });

    it('deepModelFingerprint reads the nested models, stays on a name no model defines, and ends on a cycle', () => {
      const number = { kind: 'primitive' as const, type: 'number' as const };
      const ref = (name: string) => ({ kind: 'model' as const, name });
      const detail = (field: string): Model => ({
        name: 'Detail',
        fields: [{ name: field, type: number, required: false }],
      });
      const parent: Model = { name: 'Parent', fields: [{ name: 'detail', type: ref('Detail'), required: false }] };
      expect(deepModelFingerprint(parent, [parent, detail('radius')])).not.toBe(
        deepModelFingerprint(parent, [parent, detail('diameter')]),
      );
      expect(deepModelFingerprint(parent, [parent, detail('radius')])).toBe(
        deepModelFingerprint(parent, [detail('radius'), parent]),
      );
      // A component's name is not in the list: the same on both sides.
      expect(deepModelFingerprint(parent, [parent])).toBe(deepModelFingerprint(parent, []));
      const self: Model = { name: 'Node', fields: [{ name: 'child', type: ref('Node'), required: false }] };
      expect(deepModelFingerprint(self, [self])).toContain('Node');
    });
  });
});

describe('sentOnlyComponentNames: the components every site the parser reads only sends (issue #400)', () => {
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
  const obj = (properties: Record<string, unknown>) => ({ type: 'object', properties });
  const doc = (
    paths: Record<string, unknown>,
    components: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) => ({
    openapi: '3.1.0',
    paths,
    components: { schemas: { Pet: obj({ name: { type: 'string' } }) }, ...components },
    ...extra,
  });
  const create = (requestBody: unknown, responses: Record<string, unknown> = { '204': { description: 'ok' } }) => ({
    post: { operationId: 'createPet', requestBody, responses },
  });
  const sorted = (names: Set<string>) => [...names].sort();

  it('follows a schema through the keywords the parser types it by, a discriminator’s mapping and every component it names, a cycle included', () => {
    const schemas = {
      Pet: obj({ name: { type: 'string' } }),
      Holder: obj({ pets: { type: 'array', items: ref('Pet') }, byId: { additionalProperties: ref('Byid') } }),
      Byid: { allOf: [ref('Node')] },
      Node: obj({ next: ref('Node'), kind: ref('Kind') }),
      Kind: {
        oneOf: [ref('Cat')],
        discriminator: { propertyName: 'kind', mapping: { dog: '#/components/schemas/Dog' } },
      },
      Cat: obj({}),
      Dog: obj({}),
      Unread: { not: ref('Pet'), $defs: { x: ref('Pet') } },
    };
    expect(sorted(sentOnlyComponentNames(doc({ '/h': create(json(ref('Holder'))) }, { schemas })))).toEqual([
      'Byid',
      'Cat',
      'Dog',
      'Holder',
      'Kind',
      'Node',
      'Pet',
    ]);
    // `not` and `$defs` are keywords the parser never types through, so nothing reaches `Pet` there.
    expect(sorted(sentOnlyComponentNames(doc({ '/u': create(json(ref('Unread'))) }, { schemas })))).toEqual(['Unread']);
  });

  it('reads a response, a header and a webhook as received, and nothing under a webhook’s responses, `callbacks` or an `x-` key', () => {
    const received: Array<[string, Record<string, unknown>, Record<string, unknown>?]> = [
      ['a response', create(json(ref('Pet')), { '200': { description: 'ok', ...json(ref('Pet')) } })],
      [
        'a `default` response header',
        create(json(ref('Pet')), { default: { description: 'ok', headers: { 'X-Pet': { schema: ref('Pet') } } } }),
      ],
    ];
    for (const [label, operation] of received) {
      expect(sorted(sentOnlyComponentNames(doc({ '/pets': operation }))), label).toEqual([]);
    }
    expect(sorted(sentOnlyComponentNames(doc({}, {}, { webhooks: { petAdopted: create(json(ref('Pet'))) } })))).toEqual(
      [],
    );

    const unread = {
      '/pets': {
        post: {
          operationId: 'createPet',
          requestBody: json(ref('Pet')),
          callbacks: { onDone: { '{$request.body#/url}': { post: { responses: { '200': json(ref('Pet')) } } } } },
          responses: { '204': { description: 'ok' }, 'x-sample': json(ref('Pet')) },
        },
      },
      'x-extra': { get: { responses: { '200': json(ref('Pet')) } } },
    };
    const webhooks = { petAdopted: { post: { responses: { '200': json(ref('Pet')) } } }, 'x-pets': {} };
    expect(sorted(sentOnlyComponentNames(doc(unread, {}, { webhooks })))).toEqual(['Pet']);
  });

  it('reads a `webhooks` key that starts with `x-` as a webhook, whose payload is received (#421)', () => {
    const webhooks = { 'x-pet-returned': create(json(ref('Pet'))) };
    expect(sorted(sentOnlyComponentNames(doc({ '/pets': create(json(ref('Pet'))) }, {}, { webhooks })))).toEqual([]);
  });

  it('follows a Path Item `$ref` to another `paths` or `webhooks` entry as the readers do, an `x-` extension under `paths` aside (#422)', () => {
    const paths = { '/pets': create(json(ref('Pet'))), 'x-pets': create(json(ref('Pet'))) };
    // `petReturned` receives what `/pets` sends.
    const returned = { petReturned: { $ref: '#/paths/~1pets' } };
    expect(sorted(sentOnlyComponentNames(doc(paths, {}, { webhooks: returned })))).toEqual([]);
    // `/adoptions` reads the responses of `petAdopted`, which a webhook does not.
    const adopted = { petAdopted: { post: { responses: { '200': { description: 'ok', ...json(ref('Pet')) } } } } };
    const adoptions = { ...paths, '/adoptions': { $ref: '#/webhooks/petAdopted' } };
    expect(sorted(sentOnlyComponentNames(doc(adoptions, {}, { webhooks: adopted })))).toEqual([]);
    // An extension under `paths` is no Path Item, so a `$ref` to it reaches nothing.
    const extension = { petReturned: { $ref: '#/paths/x-pets' } };
    expect(sorted(sentOnlyComponentNames(doc(paths, {}, { webhooks: extension })))).toEqual(['Pet']);
  });

  // Greptile (#421 review): the walk read every parameter of the four
  // locations, so a webhook's `Authorization` header — which the readers
  // ignore (#414) — or its `path` parameter, which `extractWebhooks` drops,
  // counted its schema as received, and a component only an operation sends
  // lost its sent-only standing for a parameter nothing types.
  it('reads no parameter the readers ignore: an Accept, Content-Type or Authorization header, or a webhook’s path parameter', () => {
    const param = (name: string, location: string) => ({ name, in: location, schema: ref('Pet') });
    const ignored = (parameters: unknown[]) => ({
      post: { operationId: 'petReturned', parameters, responses: { '200': { description: 'ok' } } },
    });
    const sends = { '/pets': create(json(ref('Pet'))) };
    for (const [label, parameters] of [
      ['an Authorization header', [param('Authorization', 'header')]],
      ['a content-type header, whatever its case', [param('content-type', 'header')]],
      ['an ACCEPT header through a ref', [{ $ref: '#/components/parameters/Accept' }]],
      ['a path parameter', [param('petId', 'path')]],
    ] as Array<[string, unknown[]]>) {
      const webhooks = { 'x-pet-returned': ignored(parameters), petAdopted: ignored(parameters) };
      const components = { parameters: { Accept: param('ACCEPT', 'header') } };
      expect(sorted(sentOnlyComponentNames(doc(sends, components, { webhooks }))), label).toEqual(['Pet']);
    }
    // A header or a query parameter the webhook does type is received, as before.
    for (const [label, parameters] of [
      ['an X-Pet header', [param('X-Pet', 'header')]],
      ['a query parameter named Authorization', [param('Authorization', 'query')]],
    ] as Array<[string, unknown[]]>) {
      const webhooks = { petAdopted: ignored(parameters) };
      expect(sorted(sentOnlyComponentNames(doc(sends, {}, { webhooks }))), label).toEqual([]);
    }
    // On an operation the ignored header is not read either: a component only it names is read by nothing.
    const paths = {
      '/pets': { get: { operationId: 'listPets', parameters: [param('Accept', 'header')], responses: {} } },
    };
    expect(sorted(sentOnlyComponentNames(doc(paths)))).toEqual([]);
  });

  it('follows every Reference Object as the readers do, and ends on one that loops or leads nowhere', () => {
    const components = {
      requestBodies: { NewPet: { $ref: '#/components/requestBodies/PetBody' }, PetBody: json(ref('Pet')) },
      parameters: { Loop: { $ref: '#/components/parameters/Loop' } },
      pathItems: { Pets: create({ $ref: '#/components/requestBodies/NewPet' }) },
    };
    const paths = {
      '/pets': { $ref: '#/components/pathItems/Pets' },
      // Read through the operation, as a Path Item's parameters are (`buildOperation`).
      '/loop': {
        parameters: [{ $ref: '#/components/parameters/Loop' }, { $ref: '#/components/parameters/None' }],
        get: { responses: {} },
      },
    };
    expect(sorted(sentOnlyComponentNames(doc(paths, components)))).toEqual(['Pet']);
  });

  it('reads a parameter by the one schema that types it, and a Path Item parameter the operation overrides not at all (review)', () => {
    const str = { type: 'string' };
    const list = (parameters: unknown[]) => ({ get: { operationId: 'listPets', parameters, responses: {} } });
    const xml = { content: { 'application/xml': { schema: ref('Pet') } } };
    const petFilter = { name: 'filter', in: 'query', schema: ref('Pet') };
    // A parameter typed as a string (`parameterTyping`), or one the parser
    // never reads, is no site: `Pet` is reached by nothing.
    const unread: Array<[string, Record<string, unknown>, Record<string, unknown>?]> = [
      ['a `content` map none of whose media types is read', { '/pets': list([{ name: 'pet', in: 'query', ...xml }]) }],
      [
        'a `content` map beside a `schema`, which wins',
        { '/pets': list([{ name: 'pet', in: 'query', schema: str, ...json(ref('Pet')) }]) },
      ],
      [
        'a Path Item parameter the operation overrides',
        { '/pets': { parameters: [petFilter], ...list([{ name: 'filter', in: 'query', schema: str }]) } },
      ],
      [
        'a Path Item header the operation overrides under another case',
        {
          '/pets': {
            parameters: [{ name: 'X-Pet', in: 'header', schema: ref('Pet') }],
            ...list([{ name: 'x-pet', in: 'header', schema: str }]),
          },
        },
      ],
      [
        'a Path Item parameter overridden through `components/parameters`',
        { '/pets': { parameters: [petFilter], ...list([{ $ref: '#/components/parameters/Filter' }]) } },
        { parameters: { Filter: { name: 'filter', in: 'query', schema: str } } },
      ],
      ['a Path Item parameter under no operation', { '/pets': { parameters: [petFilter] } }],
    ];
    for (const [label, paths, components] of unread) {
      expect(sorted(sentOnlyComponentNames(doc(paths, components))), label).toEqual([]);
    }
    const read: Array<[string, Record<string, unknown>]> = [
      [
        'the `content` entry the parser picks, beside one it does not read',
        {
          '/pets': list([
            {
              name: 'pet',
              in: 'query',
              content: { 'application/xml': { schema: str }, 'application/json': { schema: ref('Pet') } },
            },
          ]),
        },
      ],
      [
        'a Path Item parameter the operation keeps, its own of that name sitting elsewhere',
        { '/pets': { parameters: [petFilter], ...list([{ name: 'filter', in: 'header', schema: str }]) } },
      ],
      [
        'an operation parameter that overrides a Path Item one',
        { '/pets': { parameters: [{ name: 'filter', in: 'query', schema: str }], ...list([petFilter]) } },
      ],
    ];
    for (const [label, paths] of read) expect(sorted(sentOnlyComponentNames(doc(paths))), label).toEqual(['Pet']);
    // A response header is read the same way: typed as a string, it receives nothing, so `Pet` stays only sent.
    const header = create(json(ref('Pet')), { '200': { description: 'ok', headers: { 'X-Pet': xml } } });
    expect(sorted(sentOnlyComponentNames(doc({ '/pets': header })))).toEqual(['Pet']);
  });

  it('counts two keys that resolve to one name as one component only sent when both are', () => {
    const schemas = { Note: obj({}), note: obj({}) };
    const sendNote = create(json(ref('Note')));
    expect(sorted(sentOnlyComponentNames(doc({ '/notes': sendNote }, { schemas })))).toEqual([]);
    expect(
      sorted(
        sentOnlyComponentNames(
          doc(
            { '/notes': sendNote, '/notes/old': { put: { requestBody: json(ref('note')), responses: {} } } },
            { schemas },
          ),
        ),
      ),
    ).toEqual(['Note']);
  });

  it('is empty for a document that is not an object or declares no components', () => {
    expect(sentOnlyComponentNames(undefined)).toEqual(new Set());
    expect(sentOnlyComponentNames({ paths: { '/pets': create(json(ref('Pet'))) } })).toEqual(new Set());
  });
});

describe('#540', () => {
  // A site the parser ignores counted as receiving a component: the walk read
  // every response header, while `extractResponseHeaders` skips one named
  // `Content-Type` (OAS 3.x: it SHALL be ignored) and, of two keys that differ
  // in case alone, the earlier declaration (#295). A component only `createPet`
  // sends lost its sent-only standing for a header nothing types, and its field
  // object was typed as the looser component, so a caller could leave out the
  // `name` the document requires (#400).
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
  const schemas = {
    Pet: {
      type: 'object',
      properties: { owner: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
    },
    PetOwner: { type: 'object', properties: { name: { type: 'string' } } },
  };
  const createPet = (responses: Record<string, unknown>) => ({
    post: { operationId: 'createPet', requestBody: json(ref('Pet')), responses },
  });
  const doc = (
    openapi: string,
    responses: Record<string, unknown>,
    components: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) => ({
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': createPet(responses) },
    components: { schemas, ...components },
    ...extra,
  });
  /** A `204` carrying `headers`. */
  const withHeaders = (headers: Record<string, unknown>) => ({ '204': { description: 'ok', headers } });
  const sorted = (names: Set<string>) => [...names].sort();
  /** Each model's fields as `name?: Type`, the way the issue prints them. */
  const shapes = (models: Model[]): Record<string, string[]> =>
    Object.fromEntries(
      models.map(({ name, fields }) => [
        name,
        fields.map(
          ({ name, required, type }) =>
            `${name}${required ? '' : '?'}: ${type.kind === 'model' ? type.name : type.kind === 'primitive' ? type.type : type.kind}`,
        ),
      ]),
    );

  /** `createPet` beside a `GET /notes` (`listNotes`) returning `200` and `responses`: the review's documents. */
  const listNotes = (openapi: string, responses: Record<string, unknown>, components: Record<string, unknown> = {}) =>
    doc(openapi, { '204': { description: 'ok' } }, components, {
      paths: {
        '/pets': createPet({ '204': { description: 'ok' } }),
        '/notes': { get: { operationId: 'listNotes', responses: { '200': { description: 'ok' }, ...responses } } },
      },
    });

  describe.each(['3.1.0', '3.0.3'])('OAS %s', (openapi) => {
    it('skips a `Content-Type` response header by its key, whatever its case or how it is written, as `extractResponseHeaders` does', () => {
      const components = {
        headers: { Pet: { schema: ref('Pet') } },
        responses: { Created: { description: 'ok', headers: { 'Content-Type': { schema: ref('Pet') } } } },
      };
      const cases: Array<[string, Record<string, unknown>]> = [
        ['written inline', withHeaders({ 'Content-Type': { schema: ref('Pet') } })],
        ['lower-cased', withHeaders({ 'content-type': { schema: ref('Pet') } })],
        ['upper-cased', withHeaders({ 'CONTENT-TYPE': { schema: ref('Pet') } })],
        ['typed by a content map', withHeaders({ 'Content-Type': json(ref('Pet')) })],
        ['a $ref into components/headers', withHeaders({ 'Content-Type': { $ref: '#/components/headers/Pet' } })],
        ['on a response reached through components/responses', { '204': { $ref: '#/components/responses/Created' } }],
        [
          'on the default response',
          { default: { description: 'ok', headers: { 'Content-Type': { schema: ref('Pet') } } } },
        ],
        ['on a range response', { '2XX': { description: 'ok', headers: { 'Content-Type': { schema: ref('Pet') } } } }],
      ];
      for (const [label, responses] of cases) {
        expect(sorted(sentOnlyComponentNames(doc(openapi, responses, components))), label).toEqual(['Pet']);
      }
    });

    it('reads every other response header as received, `Accept` and `Authorization` included, and a `$ref`’d header by its key, not the component’s', () => {
      const components = { headers: { ContentType: { schema: ref('Pet') } } };
      const cases: Array<[string, Record<string, unknown>]> = [
        ['an X-Rate-Limit header', withHeaders({ 'X-Rate-Limit': { schema: ref('Pet') } })],
        ['an Accept header, which only the parameter rule ignores', withHeaders({ Accept: { schema: ref('Pet') } })],
        ['an Authorization header, likewise', withHeaders({ Authorization: { schema: ref('Pet') } })],
        [
          'an X-Pet header whose $ref names ContentType',
          withHeaders({ 'X-Pet': { $ref: '#/components/headers/ContentType' } }),
        ],
      ];
      for (const [label, responses] of cases) {
        expect(sorted(sentOnlyComponentNames(doc(openapi, responses, components))), label).toEqual([]);
      }
    });

    it('reads the later of two header keys that differ in case alone, the one the reader keeps (#295)', () => {
      const string = { schema: { type: 'string' } };
      const pet = { schema: ref('Pet') };
      expect(sorted(sentOnlyComponentNames(doc(openapi, withHeaders({ 'X-Pet': pet, 'x-pet': string }))))).toEqual([
        'Pet',
      ]);
      expect(sorted(sentOnlyComponentNames(doc(openapi, withHeaders({ 'x-pet': string, 'X-Pet': pet }))))).toEqual([]);
      // Both spellings of `Content-Type` are the ignored header.
      expect(
        sorted(sentOnlyComponentNames(doc(openapi, withHeaders({ 'content-type': pet, 'Content-Type': pet })))),
      ).toEqual(['Pet']);
    });

    it('types `Pet.owner` as `PetOwner2`, requiring `name`, beside a `Content-Type` header of `$ref: Pet` as it does without one (the issue’s repro)', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const sent = doc(openapi, { '204': { description: 'ok' } });
        const pathParam = doc(
          openapi,
          { '204': { description: 'ok' } },
          {},
          {
            webhooks: {
              petAdopted: {
                post: {
                  parameters: [{ name: 'pet', in: 'path', required: true, schema: ref('Pet') }],
                  requestBody: json({ type: 'object', properties: { id: { type: 'string' } } }),
                  responses: { '200': { description: 'ok' } },
                },
              },
            },
          },
        );
        const contentType = doc(openapi, withHeaders({ 'Content-Type': { schema: ref('Pet') } }));
        const expected = { Pet: ['owner?: PetOwner2'], PetOwner: ['name?: string'], PetOwner2: ['name: string'] };
        for (const [label, spec] of [
          ['sent', sent],
          ['path-param', pathParam],
          ['content-type', contentType],
        ] as const) {
          expect(shapes((await parseTempSpec(spec)).models), label).toMatchObject(expected);
        }
        // The control: a header the reader keeps receives `Pet`, whose `owner` then shares the looser `PetOwner`.
        const rateLimit = doc(openapi, withHeaders({ 'X-Rate-Limit': { schema: ref('Pet') } }));
        expect(shapes((await parseTempSpec(rateLimit)).models)).toEqual({
          Pet: ['owner?: PetOwner'],
          PetOwner: ['name?: string'],
        });
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('skips a response under a key the operation reader skips — a 1xx status code, an `x-` key, a key OpenAPI does not define — without warning about it again', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const hints = { description: 'hints', headers: { 'X-Pet': { schema: ref('Pet') } } };
        const components = { responses: { Hints: hints } };
        const cases: Array<[string, Record<string, unknown>]> = [
          ['a 103 with a header of $ref: Pet', { '103': hints }],
          ['a 103 with a body of $ref: Pet', { '103': { description: 'hints', ...json(ref('Pet')) } }],
          ['a 103 reached through components/responses', { '103': { $ref: '#/components/responses/Hints' } }],
          ['a 100', { '100': hints }],
          ['a 199', { '199': hints }],
          ['a 600 with a body', { '600': { description: 'nope', ...json(ref('Pet')) } }],
          ['a 6XX with a header', { '6XX': hints }],
          ['a 4XXX', { '4XXX': hints }],
          ['an x- key', { 'x-pet': { description: 'ext', ...json(ref('Pet')) } }],
          ['a key that is a word', { error: { description: 'err', ...json(ref('Pet')) } }],
        ];
        for (const [label, responses] of cases) {
          expect(sorted(sentOnlyComponentNames(listNotes(openapi, responses, components))), label).toEqual(['Pet']);
        }
        // The reader warns about an unrecognized key once; the walk is silent.
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('reads a `1XX` range, `default` and a 200–599 status code as received, body and headers alike, as the reader does (the control)', () => {
      const header = { description: 'r', headers: { 'X-Pet': { schema: ref('Pet') } } };
      const body = { description: 'r', ...json(ref('Pet')) };
      const cases: Array<[string, Record<string, unknown>]> = [
        ['a 1XX range with a header', { '1XX': header }],
        ['a 1XX range with a body', { '1XX': body }],
        ['a lower-cased 1xx range', { '1xx': header }],
        ['default with a header', { default: header }],
        ['a 200 with a body', { '200': body }],
        ['a 599 with a header', { '599': header }],
      ];
      for (const [label, responses] of cases) {
        expect(sorted(sentOnlyComponentNames(listNotes(openapi, responses))), label).toEqual([]);
      }
    });

    it('reads the first of two range keys that differ in case alone, the one the reader keeps', () => {
      const header = { description: 'r', headers: { 'X-Pet': { schema: ref('Pet') } } };
      const plain = { description: 'r' };
      expect(sorted(sentOnlyComponentNames(listNotes(openapi, { '4XX': plain, '4xx': header })))).toEqual(['Pet']);
      expect(sorted(sentOnlyComponentNames(listNotes(openapi, { '4xx': header, '4XX': plain })))).toEqual([]);
    });

    it('types `Pet.owner` as `PetOwner2` beside a `103` or an out-of-range key naming `Pet`, as for `sent.json`, and `oagen diff` from `sent.json` reports nothing (the review’s repro)', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const hints = { description: 'hints', headers: { 'X-Pet': { schema: ref('Pet') } } };
        const sent = doc(openapi, { '204': { description: 'ok' } });
        const earlyHints = listNotes(openapi, { '103': hints });
        const earlyHintsBody = listNotes(openapi, { '103': { description: 'hints', ...json(ref('Pet')) } });
        const outOfRange = listNotes(openapi, { '600': { description: 'nope', ...json(ref('Pet')) } });
        const expected = { Pet: ['owner?: PetOwner2'], PetOwner: ['name?: string'], PetOwner2: ['name: string'] };
        for (const [label, spec] of [
          ['early-hints', earlyHints],
          ['early-hints body', earlyHintsBody],
          ['out-of-range', outOfRange],
        ] as const) {
          expect(shapes((await parseTempSpec(spec)).models), label).toMatchObject(expected);
        }
        // The control: the parser reads a `1XX` range, so `Pet` is received and `Pet.owner` shares the looser `PetOwner`.
        const range = listNotes(openapi, { '1XX': hints });
        expect(shapes((await parseTempSpec(range)).models)).toEqual({
          Pet: ['owner?: PetOwner'],
          PetOwner: ['name?: string'],
        });
        // The `103` header on `createPet` itself is no change the differ sees (before: `model-removed PetOwner2`).
        const earlyHintsOnCreatePet = doc(openapi, { '204': { description: 'ok' }, '103': hints });
        expect(diffSpecs(await parseTempSpec(sent), await parseTempSpec(earlyHintsOnCreatePet)).changes).toEqual([]);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});

describe('#566', () => {
  // The issue's `Note`: `reply` merges `Note` back into itself and its inline
  // member redeclares `reply`, so every merge of `Note` conjoins `Note.reply`
  // with the inline `reply` — one object per pair of declarations for the
  // whole document, which the extraction builds once and types as itself
  // when a merge reaches it again.
  const s: SchemaObject = { type: 'string' };
  const bool: SchemaObject = { type: 'boolean' };
  const int: SchemaObject = { type: 'integer' };
  const ref = (name: string): SchemaObject => ({ $ref: `#/components/schemas/${name}` });
  const obj = (properties: Record<string, SchemaObject>, extra: SchemaObject = {}): SchemaObject => ({
    type: 'object',
    properties,
    ...extra,
  });
  const model = (name: string) => ({ kind: 'model', name });
  const arrayOf = (items: unknown) => ({ kind: 'array', items });
  /** `Note.reply` as the issue writes it: `Note` beside an inline member that declares `quoted` and redeclares `reply` as `inner`. */
  const selfReply = (inner: SchemaObject): SchemaObject => ({
    allOf: [ref('Note'), obj({ quoted: bool, reply: inner })],
  });
  const note = (reply: SchemaObject): Record<string, SchemaObject> => ({ Note: obj({ id: s, reply }) });
  const issueNote = note(selfReply(obj({ depth: int })));
  /** `GET /notes/{id}` (`getNote`) returning `body`, beside `schemas`, under `openapi`. */
  const doc = (openapi: string, schemas: Record<string, SchemaObject>, body: SchemaObject = ref('Note')) => ({
    openapi,
    info: { title: 'notes', version: '1' },
    paths: {
      '/notes/{id}': {
        get: {
          operationId: 'getNote',
          parameters: [{ name: 'id', in: 'path', required: true, schema: s }],
          responses: { '200': { description: 'ok', content: { 'application/json': { schema: body } } } },
        },
      },
    },
    components: { schemas },
  });
  const versions = ['3.1.0', '3.0.3'];
  // The OpenAPI version changes no result of these tests. They run for one version.
  const oneVersion = ['3.1.0'];

  async function parseWithoutWarnings(spec: Record<string, unknown>): Promise<ApiSpec> {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ir = await parseTempSpec(spec);
      expect(warnSpy).not.toHaveBeenCalled();
      return ir;
    } finally {
      warnSpy.mockRestore();
    }
  }
  /** Each model as the issue prints it. */
  const summaries = (ir: ApiSpec): string[] =>
    ir.models.map(({ fields, name }) => `${name} {${fields.map((f) => f.name).join(', ')}}`);
  /** Every model reference resolves, and every model but `roots` is referenced from a field or the response. */
  function expectConsistent(ir: ApiSpec, roots: string[]): void {
    const refs: TypeRef[] = [
      ...ir.models.flatMap((m) => m.fields.map((f) => f.type)),
      ...ir.services.flatMap((svc) => svc.operations.map((op) => op.response)),
    ];
    const referenced = new Set(refs.flatMap((r) => collectModelRefs(r)));
    const known = new Set(ir.models.map((m) => m.name));
    expect([...referenced].filter((name) => !known.has(name)).sort()).toEqual([]);
    expect([...known].filter((name) => !roots.includes(name) && !referenced.has(name)).sort()).toEqual([]);
  }
  /** A second parse reads the same IR: `oagen diff` of the document against itself reads no change. */
  async function expectStable(spec: Record<string, unknown>, ir: ApiSpec): Promise<void> {
    expect(diffSpecs(ir, await parseWithoutWarnings(spec)).changes).toEqual([]);
  }

  it.each(oneVersion)(
    "parses the issue's document under OAS %s: the re-entered reply is the conjunction's own model, typed as itself",
    async (openapi) => {
      const spec = doc(openapi, issueNote);
      const ir = await parseWithoutWarnings(spec);
      expect(summaries(ir)).toEqual([
        'Note {id, reply}',
        'NoteReply {id, reply, quoted}',
        'NoteReplyReply {id, reply, quoted, depth}',
      ]);
      const types = fieldTypesByModel(ir.models);
      expect(types['Note']?.['reply']).toEqual(model('NoteReply'));
      // `NoteReply` owns the conjunction of `Note.reply` and the inline
      // `reply`; `NoteReplyReply` is built from it, and its own `reply` is that
      // same conjunction, so it is `NoteReplyReply` itself.
      expect(types['NoteReply']?.['reply']).toEqual(model('NoteReplyReply'));
      expect(types['NoteReplyReply']?.['reply']).toEqual(model('NoteReplyReply'));
      expectConsistent(ir, ['Note']);
      await expectStable(spec, ir);
    },
  );

  it.each(oneVersion)(
    'ends two components that each merge the other and redeclare its field, under OAS %s, in either document order',
    async (openapi) => {
      const mutualNote: SchemaObject = obj({
        id: s,
        thread: { allOf: [ref('Thread'), obj({ note: obj({ depth: int }) })] },
      });
      const mutualThread: SchemaObject = obj({
        title: s,
        note: { allOf: [ref('Note'), obj({ thread: obj({ pinned: bool }) })] },
      });
      // Each component's chain is built under its own name and closes on
      // itself, whichever component is declared first: the same six models
      // in either order.
      const noteChain = [
        'NoteThread {title, note}',
        'NoteThreadNote {id, thread, depth}',
        'NoteThreadNoteThread {title, note, pinned}',
      ];
      const threadChain = [
        'ThreadNote {id, thread}',
        'ThreadNoteThread {title, note, pinned}',
        'ThreadNoteThreadNote {id, thread, depth}',
      ];
      const orders: [string, Record<string, SchemaObject>, string[]][] = [
        [
          'Note first',
          { Note: mutualNote, Thread: mutualThread },
          ['Note {id, thread}', 'Thread {title, note}', ...noteChain, ...threadChain],
        ],
        [
          'Thread first',
          { Thread: mutualThread, Note: mutualNote },
          ['Thread {title, note}', 'Note {id, thread}', ...threadChain, ...noteChain],
        ],
      ];
      for (const [label, schemas, expected] of orders) {
        const spec = doc(openapi, schemas);
        const ir = await parseWithoutWarnings(spec);
        expect(summaries(ir), label).toEqual(expected);
        const types = fieldTypesByModel(ir.models);
        expect(types['Note']?.['thread'], label).toEqual(model('NoteThread'));
        expect(types['NoteThread']?.['note'], label).toEqual(model('NoteThreadNote'));
        expect(types['NoteThreadNote']?.['thread'], label).toEqual(model('NoteThreadNoteThread'));
        expect(types['NoteThreadNoteThread']?.['note'], label).toEqual(model('NoteThreadNote'));
        expect(types['Thread']?.['note'], label).toEqual(model('ThreadNote'));
        expect(types['ThreadNote']?.['thread'], label).toEqual(model('ThreadNoteThread'));
        expect(types['ThreadNoteThread']?.['note'], label).toEqual(model('ThreadNoteThreadNote'));
        expect(types['ThreadNoteThreadNote']?.['thread'], label).toEqual(model('ThreadNoteThread'));
        expectConsistent(ir, ['Note', 'Thread']);
        await expectStable(spec, ir);
      }
    },
  );

  it.each(oneVersion)(
    'ends a typeless inline redeclaration (`reply: { description }`) under OAS %s, which annotates the inherited reply',
    async (openapi) => {
      const spec = doc(openapi, note(selfReply({ description: 'Latest reply.' })));
      const ir = await parseWithoutWarnings(spec);
      expect(summaries(ir)).toEqual([
        'Note {id, reply}',
        'NoteReply {id, reply, quoted}',
        'NoteReplyReply {id, reply, quoted}',
      ]);
      const types = fieldTypesByModel(ir.models);
      expect(types['NoteReply']?.['reply']).toEqual(model('NoteReplyReply'));
      expect(types['NoteReplyReply']?.['reply']).toEqual(model('NoteReplyReply'));
      const replyDescription = (name: string) =>
        ir.models.find((m) => m.name === name)?.fields.find((f) => f.name === 'reply')?.description;
      expect(replyDescription('Note')).toBeUndefined();
      expect(replyDescription('NoteReply')).toBe('Latest reply.');
      expect(replyDescription('NoteReplyReply')).toBe('Latest reply.');
      expectConsistent(ir, ['Note']);
      await expectStable(spec, ir);
    },
  );

  it.each(oneVersion)(
    'ends the array form (`replies` whose items merge `Note` and redeclare `replies`) under OAS %s',
    async (openapi) => {
      const replies = (items: SchemaObject): SchemaObject => ({ type: 'array', items });
      const spec = doc(openapi, {
        Note: obj({
          id: s,
          replies: replies({ allOf: [ref('Note'), obj({ quoted: bool, replies: replies(obj({ depth: int })) })] }),
        }),
      });
      const ir = await parseWithoutWarnings(spec);
      expect(summaries(ir)).toEqual([
        'Note {id, replies}',
        'NoteReply {id, replies, quoted}',
        'NoteReplyReply {id, replies, quoted, depth}',
      ]);
      const types = fieldTypesByModel(ir.models);
      expect(types['Note']?.['replies']).toEqual(arrayOf(model('NoteReply')));
      expect(types['NoteReply']?.['replies']).toEqual(arrayOf(model('NoteReplyReply')));
      expect(types['NoteReplyReply']?.['replies']).toEqual(arrayOf(model('NoteReplyReply')));
      expectConsistent(ir, ['Note']);
      await expectStable(spec, ir);
    },
  );

  it.each(oneVersion)('ends the same field nested under an inline object, under OAS %s', async (openapi) => {
    // `Note.wrapper.reply` merges `Note` and redeclares `wrapper.reply`: the
    // conjoined `wrapper` is an inline object holding the conjunction, so the
    // re-entry reaches it through `buildInlineModel`, not a merge of its own.
    const spec = doc(openapi, {
      Note: obj({
        id: s,
        wrapper: obj({ reply: { allOf: [ref('Note'), obj({ wrapper: obj({ reply: obj({ depth: int }) }) })] } }),
      }),
    });
    const ir = await parseWithoutWarnings(spec);
    expect(summaries(ir)).toEqual([
      'Note {id, wrapper}',
      'NoteWrapper {reply}',
      'NoteWrapperReply {id, wrapper}',
      'NoteWrapperReplyWrapper {reply}',
      'NoteWrapperReplyWrapperReply {id, wrapper, depth}',
      'NoteWrapperReplyWrapperReplyWrapper {reply}',
    ]);
    const types = fieldTypesByModel(ir.models);
    expect(types['NoteWrapperReplyWrapperReplyWrapper']?.['reply']).toEqual(model('NoteWrapperReplyWrapperReply'));
    expectConsistent(ir, ['Note']);
    await expectStable(spec, ir);
  });

  it.each(oneVersion)('builds a response that merges `Note` its own chain, under OAS %s', async (openapi) => {
    const spec = doc(openapi, issueNote, { allOf: [ref('Note'), obj({ author: s })] });
    const ir = await parseWithoutWarnings(spec);
    expect(summaries(ir)).toEqual([
      'Note {id, reply}',
      'GetNoteResponse {id, reply, author}',
      'GetNoteResponseReply {id, reply, quoted}',
      'GetNoteResponseReplyReply {id, reply, quoted, depth}',
      'NoteReply {id, reply, quoted}',
      'NoteReplyReply {id, reply, quoted, depth}',
    ]);
    const types = fieldTypesByModel(ir.models);
    expect(types['GetNoteResponse']?.['reply']).toEqual(model('GetNoteResponseReply'));
    expect(types['GetNoteResponseReply']?.['reply']).toEqual(model('GetNoteResponseReplyReply'));
    expect(types['GetNoteResponseReplyReply']?.['reply']).toEqual(model('GetNoteResponseReplyReply'));
    expectConsistent(ir, ['Note']);
    await expectStable(spec, ir);
  });

  it.each(oneVersion)('ends the walk that predicts the names a union variant mints, under OAS %s', async (openapi) => {
    // The response is a `oneOf` of an object variant holding the issue's
    // field beside an array variant: naming the array variant reads every
    // name the object variant's properties mint (`mintedChildNameEntries`),
    // re-entering each merge's own properties as the extractor does.
    const body: SchemaObject = {
      oneOf: [
        obj(
          { kind: { const: 'a' }, reply: { allOf: [ref('Note'), obj({ reply: obj({ depth: int }) })] } },
          { title: 'A' },
        ),
        { type: 'array', items: obj({ x: s }) },
      ],
    };
    const spec = doc(openapi, issueNote, body);
    const ir = await parseWithoutWarnings(spec);
    expect(summaries(ir)).toEqual([
      'Note {id, reply}',
      'GetNoteResponse {kind, reply}',
      'GetNoteResponseReply {id, reply}',
      'GetNoteResponseReplyReply {id, reply, quoted, depth}',
      'GetNoteResponseReplyReplyReply {id, reply, quoted, depth}',
      'GetNoteResponseItem {x}',
      'NoteReply {id, reply, quoted}',
      'NoteReplyReply {id, reply, quoted, depth}',
    ]);
    const types = fieldTypesByModel(ir.models);
    expect(types['GetNoteResponseReplyReplyReply']?.['reply']).toEqual(model('GetNoteResponseReplyReplyReply'));
    expectConsistent(ir, ['Note']);
    await expectStable(spec, ir);
  });

  // Review of #596: the conjunction a typeless redeclaration annotates keeps
  // the wrapper `Note.reply` wears, and every unwrap of it made a copy the
  // guard had never met, so every nullable form still overflowed. The path
  // is keyed by the declaration a schema stands for (`sourceDeclaration`).
  const nullable = (inner: unknown) => ({ kind: 'nullable', inner });
  /** `schema` admitting `null` in the version's own spelling: OAS 3.0 `nullable: true`, OAS 3.1 `type: ['object', 'null']`. */
  const nullableObject = (openapi: string, schema: SchemaObject): SchemaObject =>
    openapi === '3.0.3' ? { type: 'object', nullable: true, ...schema } : { type: ['object', 'null'], ...schema };
  const typelessReply = selfReply({ description: 'Latest reply.' });
  const replyDescription = (ir: ApiSpec, name: string): string | undefined =>
    ir.models.find((m) => m.name === name)?.fields.find((f) => f.name === 'reply')?.description;

  it.each(versions)(
    'ends a typeless redeclaration under a nullable `Note.reply` under OAS %s: the three models, `reply` nullable at every level',
    async (openapi) => {
      const spec = doc(openapi, note(nullableObject(openapi, typelessReply)));
      const ir = await parseWithoutWarnings(spec);
      expect(summaries(ir)).toEqual([
        'Note {id, reply}',
        'NoteReply {id, reply, quoted}',
        'NoteReplyReply {id, reply, quoted}',
      ]);
      const types = fieldTypesByModel(ir.models);
      expect(types['Note']?.['reply']).toEqual(nullable(model('NoteReply')));
      expect(types['NoteReply']?.['reply']).toEqual(nullable(model('NoteReplyReply')));
      expect(types['NoteReplyReply']?.['reply']).toEqual(nullable(model('NoteReplyReply')));
      expect(replyDescription(ir, 'Note')).toBeUndefined();
      expect(replyDescription(ir, 'NoteReply')).toBe('Latest reply.');
      expect(replyDescription(ir, 'NoteReplyReply')).toBe('Latest reply.');
      expectConsistent(ir, ['Note']);
      await expectStable(spec, ir);
    },
  );

  it('reads the two nullable spellings of `Note.reply` alike', async () => {
    const flagged = await parseWithoutWarnings(
      doc('3.1.0', note({ type: 'object', nullable: true, ...typelessReply })),
    );
    const listed = await parseWithoutWarnings(doc('3.1.0', note({ type: ['object', 'null'], ...typelessReply })));
    expect(summaries(listed)).toEqual(summaries(flagged));
    expect(diffSpecs(flagged, listed).changes).toEqual([]);
  });

  it.each(versions)(
    'ends nullable array items (`replies` whose items merge `Note` and redeclare `replies` typeless) under OAS %s',
    async (openapi) => {
      const merge = (items: SchemaObject): Record<string, SchemaObject> => ({
        Note: obj({ id: s, replies: { type: 'array', items } }),
      });
      const members: SchemaObject = { allOf: [ref('Note'), obj({ replies: { description: 'x' } })] };
      // The typeless `replies` annotates the conjunction, whose items are the
      // document's own, so the merge closes on `NoteReply` exactly as the plain
      // typeless array form does — the item nullable.
      const plain = await parseWithoutWarnings(doc(openapi, merge(members)));
      expect(summaries(plain)).toEqual(['Note {id, replies}', 'NoteReply {id, replies}']);
      expect(fieldTypesByModel(plain.models)['NoteReply']?.['replies']).toEqual(arrayOf(model('NoteReply')));
      const spec = doc(openapi, merge(nullableObject(openapi, members)));
      const ir = await parseWithoutWarnings(spec);
      expect(summaries(ir)).toEqual(summaries(plain));
      const types = fieldTypesByModel(ir.models);
      expect(types['Note']?.['replies']).toEqual(arrayOf(nullable(model('NoteReply'))));
      expect(types['NoteReply']?.['replies']).toEqual(arrayOf(nullable(model('NoteReply'))));
      expectConsistent(ir, ['Note']);
      await expectStable(spec, ir);
    },
  );

  it.each(versions)(
    'ends two components that each merge the other under a nullable field and redeclare its field typeless, under OAS %s',
    async (openapi) => {
      const spec = doc(openapi, {
        Note: obj({
          id: s,
          thread: nullableObject(openapi, { allOf: [ref('Thread'), obj({ note: { description: 'The note.' } })] }),
        }),
        Thread: obj({
          title: s,
          note: nullableObject(openapi, { allOf: [ref('Note'), obj({ thread: { description: 'The thread.' } })] }),
        }),
      });
      const ir = await parseWithoutWarnings(spec);
      // The same six chain models the typed pair gives (above), each
      // component's chain under its own name, every link nullable.
      expect(summaries(ir)).toEqual([
        'Note {id, thread}',
        'Thread {title, note}',
        'NoteThread {title, note}',
        'NoteThreadNote {id, thread}',
        'NoteThreadNoteThread {title, note}',
        'ThreadNote {id, thread}',
        'ThreadNoteThread {title, note}',
        'ThreadNoteThreadNote {id, thread}',
      ]);
      const types = fieldTypesByModel(ir.models);
      expect(types['Note']?.['thread']).toEqual(nullable(model('NoteThread')));
      expect(types['NoteThread']?.['note']).toEqual(nullable(model('NoteThreadNote')));
      expect(types['NoteThreadNote']?.['thread']).toEqual(nullable(model('NoteThreadNoteThread')));
      expect(types['NoteThreadNoteThread']?.['note']).toEqual(nullable(model('NoteThreadNote')));
      expect(types['Thread']?.['note']).toEqual(nullable(model('ThreadNote')));
      expect(types['ThreadNote']?.['thread']).toEqual(nullable(model('ThreadNoteThread')));
      expect(types['ThreadNoteThread']?.['note']).toEqual(nullable(model('ThreadNoteThreadNote')));
      expect(types['ThreadNoteThreadNote']?.['thread']).toEqual(nullable(model('ThreadNoteThread')));
      expectConsistent(ir, ['Note', 'Thread']);
      await expectStable(spec, ir);
    },
  );

  it.each(oneVersion)(
    'ends a nullable `oneOf` wrapper around the merge under OAS %s: the wrapper and its conjunction share the one branch',
    async (openapi) => {
      const spec = doc(openapi, note({ oneOf: [typelessReply, { type: 'null' }] }));
      const ir = await parseWithoutWarnings(spec);
      // The branch carries the `allOf`, and the conjunction annotating the
      // wrapper collapses to the same branch, so `NoteReply`'s own `reply`
      // is `NoteReply` itself, the annotation on the field.
      expect(summaries(ir)).toEqual(['Note {id, reply}', 'NoteReply {id, reply, quoted}']);
      const types = fieldTypesByModel(ir.models);
      expect(types['Note']?.['reply']).toEqual(nullable(model('NoteReply')));
      expect(types['NoteReply']?.['reply']).toEqual(nullable(model('NoteReply')));
      expect(replyDescription(ir, 'Note')).toBeUndefined();
      expect(replyDescription(ir, 'NoteReply')).toBe('Latest reply.');
      expectConsistent(ir, ['Note']);
      await expectStable(spec, ir);
    },
  );

  it.each(oneVersion)('ends a single-member `allOf` wrapper around the merge under OAS %s', async (openapi) => {
    const spec = doc(openapi, note({ allOf: [typelessReply] }));
    const ir = await parseWithoutWarnings(spec);
    expect(summaries(ir)).toEqual(['Note {id, reply}', 'NoteReply {id, reply, quoted}']);
    const types = fieldTypesByModel(ir.models);
    expect(types['Note']?.['reply']).toEqual(model('NoteReply'));
    expect(types['NoteReply']?.['reply']).toEqual(model('NoteReply'));
    expect(replyDescription(ir, 'NoteReply')).toBe('Latest reply.');
    expectConsistent(ir, ['Note']);
    await expectStable(spec, ir);
  });

  it.each(versions)(
    'ends the walk that predicts the names a union variant mints, the field nullable and redeclared typeless, under OAS %s',
    async (openapi) => {
      const body: SchemaObject = {
        oneOf: [
          obj(
            {
              kind: { const: 'a' },
              reply: nullableObject(openapi, {
                allOf: [ref('Note'), obj({ reply: { description: 'Latest reply.' } })],
              }),
            },
            { title: 'A' },
          ),
          { type: 'array', items: obj({ x: s }) },
        ],
      };
      const spec = doc(openapi, note(nullableObject(openapi, typelessReply)), body);
      const ir = await parseWithoutWarnings(spec);
      expect(summaries(ir)).toEqual([
        'Note {id, reply}',
        'GetNoteResponse {kind, reply}',
        'GetNoteResponseReply {id, reply}',
        'GetNoteResponseReplyReply {id, reply, quoted}',
        'GetNoteResponseReplyReplyReply {id, reply, quoted}',
        'GetNoteResponseItem {x}',
        'NoteReply {id, reply, quoted}',
        'NoteReplyReply {id, reply, quoted}',
      ]);
      const types = fieldTypesByModel(ir.models);
      expect(types['GetNoteResponse']?.['reply']).toEqual(nullable(model('GetNoteResponseReply')));
      expect(types['GetNoteResponseReplyReplyReply']?.['reply']).toEqual(
        nullable(model('GetNoteResponseReplyReplyReply')),
      );
      expectConsistent(ir, ['Note']);
      await expectStable(spec, ir);
    },
  );

  it.each(oneVersion)(
    'types a multi-type `Note.reply` (`type: [object, string]`, redeclared typeless) as the model on the path under OAS %s, every reference resolving',
    async (openapi) => {
      // Greptile on the cascaded head: `buildTypeRef` reads each type of the
      // list from a copy of its own, which stood for nothing, so the type
      // builder named `NoteReplyReplyReply` where the extractor, meeting the
      // conjunction again, built nothing.
      // #616: `Note` is `type: 'object'`, which no string satisfies, so the
      // `string` copy of the list is left out and the field is the model on
      // the path alone — not that model twice.
      const cases: [string, string[], 'model' | 'nullable'][] = [
        ['without null', ['object', 'string'], 'model'],
        ['with null', ['object', 'string', 'null'], 'nullable'],
      ];
      for (const [label, type, kind] of cases) {
        const spec = doc(
          openapi,
          note({ type, allOf: [ref('Note'), { properties: { reply: { description: 'x' } } }] }),
        );
        const ir = await parseWithoutWarnings(spec);
        expect(summaries(ir), label).toEqual([
          'Note {id, reply}',
          'NoteReply {id, reply}',
          'NoteReplyReply {id, reply}',
        ]);
        const types = fieldTypesByModel(ir.models);
        // Each type of the list is read from its own copy, each standing for
        // the field's declaration, so every one of them names the model on
        // the path: `NoteReplyReply`'s own `reply` is `NoteReplyReply`.
        // The `object` copy is the one the `allOf` admits (#616).
        const chain: [string, string][] = [
          ['Note', 'NoteReply'],
          ['NoteReply', 'NoteReplyReply'],
          ['NoteReplyReply', 'NoteReplyReply'],
        ];
        for (const [owner, target] of chain) {
          const reply = types[owner]?.['reply'] as TypeRef | undefined;
          expect(reply?.kind, `${label}: ${owner}.reply`).toBe(kind);
          expect([...new Set(reply ? collectModelRefs(reply) : [])], `${label}: ${owner}.reply`).toEqual([target]);
        }
        expectConsistent(ir, ['Note']);
        await expectStable(spec, ir);
      }
    },
  );
});
