import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  makeDocumentFromString,
  bundleDocument,
  createConfig,
  escapePointerFragment,
  BaseResolver,
  Oas3_1Types,
} from '@redocly/openapi-core';
import { SpecParseError } from '../errors.js';
import { schemaRefTokens } from './schema-refs.js';

export interface BundledSpec {
  parsed: Record<string, unknown>;
  specPath: string;
}

export async function loadAndBundleSpec(specPath: string): Promise<BundledSpec> {
  const absolutePath = resolve(specPath);
  const content = await readFile(absolutePath, 'utf-8');
  const document = makeDocumentFromString(content, pathToFileURL(absolutePath).href);
  // The bundler rewrites the document in place, and a YAML alias makes one
  // object stand in two places. So each place gets a value of its own first,
  // and an alias is one object again after the bundle (see `AliasCopies`).
  const copies: AliasCopies = { originals: new Map(), size: 0 };
  try {
    writeOutAliases(document.parsed, copies, absolutePath);
  } catch (error) {
    if (!(error instanceof AliasWriteOutError)) throw error;
    throw new SpecParseError(`Failed to parse spec: ${error.message}`, error.hint);
  }
  // What the bundler rewrites is recorded first and written back once it is
  // done (see `SchemaMappingTarget`).
  const mappingTargets = recordSchemaMappingTargets(document.parsed);
  const ownSchemaKeys = new Set(Object.keys(componentSchemasOf(document.parsed) ?? {}));

  const config = await createConfig({});
  const resolver = new WrittenOutResolver(copies);

  const result = await bundleDocument({
    document,
    config,
    types: Oas3_1Types,
    externalRefResolver: resolver,
    dereference: false,
  });

  if (result.problems.some((p) => p.severity === 'error')) {
    const errors = result.problems
      .filter((p) => p.severity === 'error')
      .map((p) => p.message)
      .join('\n');
    throw new SpecParseError(
      `Failed to parse spec: ${errors}`,
      `Check the OpenAPI spec at "${absolutePath}" for syntax errors. Run a linter such as \`npx @redocly/cli lint ${specPath}\` to identify issues.`,
    );
  }

  const parsed = result.bundle.parsed as Record<string, unknown>;
  restoreSchemaMappingTargets(parsed, mappingTargets, ownSchemaKeys);
  restoreAliases(parsed, copies);
  return { parsed, specPath: absolutePath };
}

/**
 * The copies of the objects that a YAML alias puts in two places, each with
 * the object it is a copy of. The YAML parser gives one object for an anchor
 * and for each alias of it, and the bundler writes into the objects that it
 * reads. It copies the target of a `$ref` over a `$ref` that is the value of
 * an `example`, or of a key of an `x-` value, and it leaves the `$ref` of a
 * schema as written (`replaceRef` in `@redocly/openapi-core`). With
 * `a: &s { $ref: '#/components/schemas/Owner' }` and `b: { example: *s }`,
 * the write for the `example` took the `$ref` from the property `a`. The
 * property was a model of its own (`NoteA`), where the same document with
 * the two values written out gives `Owner`.
 *
 * So the bundler reads a document in which each place holds a value of its
 * own (`writeOutAliases`). The bundled document is then the one that the
 * written-out text gives, value for value. After the bundle, a copy that the
 * bundler left equal to its object is that object again (`restoreAliases`).
 * Thus the parser finds an alias as one object where the bundler wrote the
 * same in each place. The parser tells an Operation Object by identity, and
 * one Path Item that an alias puts under two paths stays one object.
 *
 * A document with no alias gets no copy, and a JSON file cannot hold an
 * alias: the bundler reads both as they are. The loader does not read a
 * document that a `transformSpec` hook returns, so the objects that such a
 * document shares stay shared.
 */
interface AliasCopies {
  /** Each copy, with the object that it is a copy of. */
  readonly originals: Map<object, object>;
  /** The size of the copies so far, for the document and its external files together (see `MAX_ALIAS_COPY_SIZE`). */
  size: number;
}

/** A list or a map of the YAML parser. Each other value is one value: a scalar, a `!!set`, a `!!binary`. */
type Container = unknown[] | Record<string, unknown>;

function isContainer(value: unknown): value is Container {
  if (Array.isArray(value)) return true;
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

/**
 * The largest size of the copies that `writeOutAliases` makes, for the
 * document and its external files together. The size of one copy is what
 * the loader allocates for it: 1 for the list or the map, and 1 for each
 * entry of the list or each field of the map. An entry that is a string, a
 * number, a `!!binary` value or a `!!set` value costs that 1 only: the copy
 * holds the same value, not a copy of it. `writeOutAliases` adds the size
 * of a copy before it makes the copy, so the loader stops before the
 * allocation that passes the limit.
 *
 * Without a limit, a small file makes the loader run until the memory is
 * full, in two ways. Aliases of a value that holds aliases grow with each
 * level: a file of 945 characters with 10 levels of 10 aliases writes out
 * to a size of 46,913,580,120. And one large value can have many aliases:
 * a list of 1,000,000 numbers with 3,000 aliases has a size of
 * 3,000,003,000 in 3,000 copies. Before the loader wrote the aliases out,
 * it read each such file in less than 1 s when the values were in a
 * `default`: an alias was one object, and the bundler does not walk a
 * `default`.
 *
 * The WorkOS spec (60 anchors, 253 aliases) needs a size of 1,283, and the
 * limit is 3,897 times that number. At the limit the loader takes about 1 s,
 * and the process holds about 560 MB at most. That is the measure for
 * copies of lists of empty maps, the form with the most memory for each
 * unit of size (about 90 bytes). A list of numbers costs 8 bytes for each
 * entry. A document with 7 levels of 6 aliases has a size of 1,477,998 and
 * loads in about 0.2 s. With 8 levels the size is 8,868,300, and the loader
 * stops in about 0.5 s.
 */
export const MAX_ALIAS_COPY_SIZE = 5_000_000;

/**
 * A document that `writeOutAliases` cannot write out, with the `hint` of
 * the `SpecParseError` for it. The loader fails the parse.
 *
 * - A value holds itself: `&a [*a]`, or a map with a key that names the
 *   anchor of the map. Such a value has no written-out form and no JSON
 *   form, and the bundler follows it until the stack overflows.
 * - The copies for the aliases have a size of more than `MAX_ALIAS_COPY_SIZE`.
 */
class AliasWriteOutError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

/**
 * Give each place under `root` a value of its own (see `AliasCopies`). The
 * first place of an object, in document order, keeps the object. Each later
 * place gets a copy of the object and of each list and map below it, and
 * `copies` records each copy with its object. A document with no alias gets
 * no copy. The walk stops with an `AliasWriteOutError` on a value that holds
 * itself, and before a copy that makes the size of the copies more than
 * `MAX_ALIAS_COPY_SIZE`. The message names `file`, the file that `root` is
 * the content of.
 */
function writeOutAliases(root: unknown, copies: AliasCopies, file: string): void {
  const placed = new Set<object>();
  // The lists and maps around the place at hand, and the reference tokens that lead to it.
  const around: Container[] = [];
  // The token of a list entry is its index as a number, so a list of many entries costs no string for each entry.
  const tokens: Array<string | number> = [];
  const pointer = (depth: number): string =>
    `#/${tokens
      .slice(0, depth)
      .map((token) => escapePointerFragment(token))
      .join('/')}`;

  const below = (value: unknown, token: string | number, copy: boolean): unknown => {
    tokens.push(token);
    const standing = valueAt(value, copy);
    tokens.pop();
    return standing;
  };
  /** The value that stands at the place at hand: `value`, or a copy when `value` stands in an earlier place too. */
  const valueAt = (value: unknown, copy: boolean): unknown => {
    if (!isContainer(value)) return value;
    const holder = around.indexOf(value);
    if (holder !== -1) {
      throw new AliasWriteOutError(
        `the YAML alias at "${pointer(tokens.length)}" in "${file}" names the value at "${pointer(holder)}", which holds the alias. A value that holds itself has no JSON form.`,
        'Write the value out in the place of the alias. An OpenAPI document is a tree of values.',
      );
    }
    const copied = copy || placed.has(value);
    placed.add(value);
    if (copied) {
      // The walk adds the size of a copy before it makes the copy (see `MAX_ALIAS_COPY_SIZE`).
      copies.size += 1 + (Array.isArray(value) ? value.length : Object.keys(value).length);
      if (copies.size > MAX_ALIAS_COPY_SIZE) {
        throw new AliasWriteOutError(
          `the YAML aliases of the document write out to more than ${MAX_ALIAS_COPY_SIZE.toLocaleString('en-US')} list entries and map fields. The loader stopped in "${file}".`,
          'Use fewer aliases of a large value, or of a value that holds aliases. Each alias is a copy of the value and of each list and map below it.',
        );
      }
    }
    around.push(value);
    let standing: Container = value;
    if (copied) {
      standing = Array.isArray(value)
        ? value.map((item, index) => below(item, index, true))
        : Object.fromEntries(Object.entries(value).map(([key, held]) => [key, below(held, key, true)]));
      copies.originals.set(standing, copies.originals.get(value) ?? value);
    } else if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        const held = below(value[index], index, false);
        if (held !== value[index]) value[index] = held;
      }
    } else {
      for (const key of Object.keys(value)) {
        const held = below(value[key], key, false);
        if (held !== value[key]) value[key] = held;
      }
    }
    around.pop();
    return standing;
  };
  valueAt(root, false);
}

/**
 * Put back each object that `writeOutAliases` copied where the bundler left
 * the copy equal to it (see `AliasCopies`). A copy that the bundler wrote
 * differently stays: each of the two places then holds what the bundler
 * gave it, as in the written-out document. The bundler can make a value
 * that holds itself (`Note: { example: { $ref: '#/components/schemas/Note' } }`),
 * and `isDeepStrictEqual` ends on such a value.
 */
function restoreAliases(document: unknown, copies: AliasCopies): void {
  if (copies.originals.size === 0) return;
  // The bundler can put one object in two places too, so the walk reads each holder one time.
  const seen = new Set<object>();
  const restore = (holder: Container): void => {
    if (seen.has(holder)) return;
    seen.add(holder);
    const slots = holder as Record<string | number, unknown>;
    const restoreAt = (key: string | number): void => {
      const held = slots[key];
      if (!isContainer(held)) return;
      const original = copies.originals.get(held);
      if (original !== undefined && isDeepStrictEqual(held, original)) slots[key] = original;
      restore(slots[key] as Container);
    };
    if (Array.isArray(holder)) for (let index = 0; index < holder.length; index++) restoreAt(index);
    else for (const key of Object.keys(holder)) restoreAt(key);
  };
  if (isContainer(document)) restore(document);
}

/**
 * The resolver of the files that an external `$ref` names. It reads each
 * file as `loadAndBundleSpec` reads the document: each place holds a value
 * of its own (`writeOutAliases`), and the copies of each file count
 * against the one limit (`MAX_ALIAS_COPY_SIZE`). A file that the walk stops on
 * answers no `$ref`, and the bundler reports the `$ref` with the reason.
 */
class WrittenOutResolver extends BaseResolver {
  constructor(private readonly copies: AliasCopies) {
    super();
  }

  override parseDocument(
    ...args: Parameters<BaseResolver['parseDocument']>
  ): ReturnType<BaseResolver['parseDocument']> {
    const document = super.parseDocument(...args);
    writeOutAliases(document.parsed, this.copies, document.source.absoluteRef);
    return document;
  }
}

/**
 * A discriminator `mapping` entry whose target is a `$ref` into
 * `components/schemas`, as the document spells it (#539, #619). The bundler
 * follows every such target to the schema it stands for — through a
 * component that is an alias (`Hound: { $ref: '#/components/schemas/
 * Shelter/properties/dog' }`; #619 review) — and, when that schema is no
 * component of its own, hoists it into a component named by its pointer's
 * last token (`dog`: the very object `Shelter.dog` is, not a copy, stepped
 * to `dog-2` when a component `dog` of another shape exists) and rewrites
 * the entry to it (`DiscriminatorMapping.leave` in `@redocly/openapi-core`'s
 * bundle visitor): `dog: '#/components/schemas/Shelter/properties/dog'`
 * and `dog: '#/components/schemas/Hound'` alike become `#/components/
 * schemas/dog`, and an alias of a component the component it aliases,
 * while a variant written as the same pointer or alias is left as written.
 * Read so, the entry would name the model built for the component the
 * bundler added (`Dog`), which no variant, field or operation references,
 * instead of the model built for the schema it stands for (`ShelterDog`).
 * So every such entry is recorded before the bundle
 * (`recordSchemaMappingTargets`) and written back after it, the component
 * the bundler added for it dropped (`restoreSchemaMappingTargets`): the
 * parser reads the entry as the document wrote it — as it reads one
 * `transformSpec` writes — and settles it to the model the schema it
 * stands for is built as (`deferPointerMappingEntries`). A target that is
 * a pointer into another section of the document, or into another file,
 * is no schema `$ref` the parser follows, and is left to the bundler.
 */
interface SchemaMappingTarget {
  /** The `mapping` object, which the bundler rewrites in place. */
  mapping: Record<string, unknown>;
  /** The discriminator value the entry is for. */
  value: string;
  /** The target as the document wrote it. */
  target: string;
}

/** Every schema mapping target under `document` (see `SchemaMappingTarget`), before the bundler reads it. */
function recordSchemaMappingTargets(document: unknown): SchemaMappingTarget[] {
  const targets: SchemaMappingTarget[] = [];
  walkObjects(document, (node) => {
    const mapping = isRecord(node.discriminator) ? node.discriminator.mapping : undefined;
    if (!isRecord(mapping)) return;
    for (const [value, target] of Object.entries(mapping)) {
      if (typeof target === 'string' && schemaRefTokens(target) !== undefined) targets.push({ mapping, value, target });
    }
  });
  return targets;
}

/**
 * Write every recorded target the bundler rewrote back as written, and
 * drop each component the bundler added for one — a key `components/
 * schemas` lacked before the bundle (`ownSchemaKeys`) — once nothing in
 * the document names it any more: a `$ref` of the document's own could
 * name no component the document lacked, so only another rewrite the
 * bundler made (one left to it, see `SchemaMappingTarget`) can, and a
 * component so named is kept. A target rewritten to a component the
 * document declares itself — the component an alias stands for, or one
 * the bundler found equal to the schema pointed at — is written back too:
 * the entry names the schema it stands for, not a look-alike, and the
 * parser reads the alias itself.
 */
function restoreSchemaMappingTargets(
  document: Record<string, unknown>,
  targets: readonly SchemaMappingTarget[],
  ownSchemaKeys: ReadonlySet<string>,
): void {
  const added = new Set<string>();
  for (const { mapping, value, target } of targets) {
    const rewritten = mapping[value];
    if (rewritten === target) continue;
    const key = schemaRefTokens(rewritten)?.[0];
    if (key !== undefined && !ownSchemaKeys.has(key)) added.add(key);
    mapping[value] = target;
  }
  if (added.size === 0) return;
  walkObjects(document, (node) => {
    for (const value of Object.values(node)) {
      const key = schemaRefTokens(value)?.[0];
      if (key !== undefined) added.delete(key);
    }
  });
  const schemas = componentSchemasOf(document);
  if (schemas === undefined) return;
  for (const key of added) delete schemas[key];
}

/** The document's `components.schemas` map, when it has one. */
function componentSchemasOf(document: unknown): Record<string, unknown> | undefined {
  if (!isRecord(document) || !isRecord(document.components)) return undefined;
  return isRecord(document.components.schemas) ? document.components.schemas : undefined;
}

/** Call `visit` on every object under `node`, each once: the document is a tree, and a node that stands in two places is visited once. */
function walkObjects(
  node: unknown,
  visit: (object: Record<string, unknown>) => void,
  seen: WeakSet<object> = new WeakSet(),
): void {
  if (typeof node !== 'object' || node === null || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) walkObjects(item, visit, seen);
    return;
  }
  const object = node as Record<string, unknown>;
  visit(object);
  for (const value of Object.values(object)) walkObjects(value, visit, seen);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
