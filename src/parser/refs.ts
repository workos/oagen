import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  makeDocumentFromString,
  bundleDocument,
  createConfig,
  escapePointerFragment,
  BaseResolver,
  Oas3_1Types,
  type Config,
} from '@redocly/openapi-core';
import * as redocly from '@redocly/openapi-core';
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

  const config = await bundlerConfig();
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
 * The files that Redocly loads as the plugin of a project, relative to the
 * working directory (`@theme/plugin.js` and two more). Redocly exports the
 * list and does not document it. So the loader reads it from the namespace
 * of the package. A version with no such list, or with a value of a
 * different type, then gives `undefined`, not an error at import. The loader
 * then cannot tell what a config depends on, and each parse gets a config of
 * its own.
 */
const exportedPluginPaths: unknown = (redocly as { DEFAULT_PROJECT_PLUGIN_PATHS?: unknown })
  .DEFAULT_PROJECT_PLUGIN_PATHS;
const projectPluginPaths: readonly string[] | undefined =
  Array.isArray(exportedPluginPaths) && exportedPluginPaths.every((file) => typeof file === 'string')
    ? exportedPluginPaths
    : undefined;

/**
 * A new config of the bundler. Each config that the loader builds comes
 * from this function, so each bundle has the one setting below.
 *
 * `resolve.doNotResolveExamples` is the setting of Redocly for the
 * `example` of a Schema Object, a Parameter Object, a Header Object and a
 * Media Type Object (#865). An `example` is a value, not a Reference
 * Object. Without the setting, the bundler reads a `$ref` that is the value
 * of an `example` as a reference: it copies the target over the `$ref`, it
 * loads the file or the URL that the text names, and it fails the parse
 * when the text names nothing. With the setting, the bundler does not read
 * an `example`, in the document and in each external file. So an `example`
 * stays as the document writes it, as a `default`, a `const`, an entry of
 * `examples` and the `value` of an Example Object do.
 *
 * The bundler knows an `example` by the type of the place, not by the name
 * of the key. Its type tree marks the four fields (`isExample`), and the
 * setting makes each of them a field that the bundler does not resolve
 * (`normalizeTypes` in `@redocly/openapi-core`). A property, a header or a
 * component with the name `example` is not such a field, and neither is a
 * key `example` of an `x-` value: the bundler reads each of them as before.
 */
function newBundlerConfig(): Promise<Config> {
  return createConfig({ resolve: { doNotResolveExamples: true } });
}

/**
 * The config of the bundler, with the working directory that the loader
 * read before the build. A build from the settings of `newBundlerConfig`
 * gives an equal config each time.
 * Redocly walks its tree of config types two times for each build. That is
 * about one third of the time of a small parse in a warm process. So the
 * loader builds the config one time, and each parse gets that one.
 *
 * Two things that can change in one process go into a config. No
 * environment variable does.
 *
 * - The working directory, where Redocly looks for the plugin file of a
 *   project. The loader builds a new config after the directory changes.
 *   This key is a second guard: a config with no plugin of a project is
 *   equal for each directory. The key keeps the result exact if a later
 *   version of Redocly reads another file of the directory.
 * - The plugin file of that directory, at one of `projectPluginPaths`. The
 *   loader looks for it before each parse, as Redocly does for each config.
 *   When the file is there, the parse gets a config of its own, and the
 *   loader does not keep it. Thus Redocly loads the plugin by its own
 *   rules, as before.
 *
 * Redocly reads the working directory again during the build. In a worker
 * thread, a `process.chdir` of the main thread can come between the read of
 * the loader and that read. So the loader keeps a config only when Redocly
 * built it with no plugin of a project (`hasProjectPlugin`). Such a config
 * is equal for each directory.
 *
 * A bundle writes to two sets of its config (`_usedRules` and
 * `_usedVersions`). It adds the ids of the rules that it asks for and the
 * version of the document. Only `Config.getUnusedRules` reads the sets, and
 * no bundle calls it. So a parse cannot tell which parses came before it.
 *
 * The value is the promise of the build. Parses that start during a build
 * wait for that build. The loader does not keep a build that fails. An
 * empty slot is always correct: the next parse builds a config.
 *
 * A parse gets the config of another parse only when that config has no
 * plugin of a project. When a build found a plugin or failed, the parse
 * that started it gets the result of that build. Each parse that waited
 * for it builds a config of its own, as each parse did before.
 */
let sharedConfig: { cwd: string; config: Promise<Config> } | undefined;

/**
 * True when Redocly built `config` with a plugin of a project. Redocly puts
 * the plugins of the project before its one built-in plugin. So a config
 * with no plugin of a project holds the built-in plugin alone. A config
 * with no list of plugins is not one that the loader can share.
 */
function hasProjectPlugin(config: Config): boolean {
  return (config as Partial<Config> | undefined)?.plugins?.length !== 1;
}

/** The config for a bundle in the working directory of the process (see `sharedConfig`). */
function bundlerConfig(): Promise<Config> {
  const cwd = process.cwd();
  if (projectPluginPaths === undefined || projectPluginPaths.some((file) => existsSync(resolve(cwd, file)))) {
    return newBundlerConfig();
  }
  if (sharedConfig?.cwd !== cwd) {
    const config = newBundlerConfig();
    sharedConfig = { cwd, config };
    const drop = (): void => {
      sharedConfig = undefined;
    };
    config.then((built) => {
      if (hasProjectPlugin(built)) drop();
    }, drop);
    return config;
  }
  const own = (): Promise<Config> => newBundlerConfig();
  return sharedConfig.config.then((config) => (hasProjectPlugin(config) ? own() : config), own);
}

/**
 * The copies of the objects that a YAML alias puts in two places, each with
 * the object it is a copy of. The YAML parser gives one object for an anchor
 * and for each alias of it, and the bundler writes into the objects that it
 * reads. It copies the target of a `$ref` over a `$ref` that is the value of
 * a key of an `x-` value, and it leaves the `$ref` of a schema as written
 * (`replaceRef` in `@redocly/openapi-core`). With
 * `a: &s { $ref: '#/components/schemas/Owner' }` and
 * `b: { x-note: { inner: *s } }`, the write for the `x-` value took the
 * `$ref` from the property `a`. The property was a model of its own
 * (`NoteA`), where the same document with the two values written out gives
 * `Owner`. The bundler does not read an `example` (`newBundlerConfig`), so
 * it writes nothing there.
 *
 * So the bundler reads a document in which each place holds a value of its
 * own (`writeOutAliases`). The bundled document is then the one that the
 * written-out text gives, value for value. After the bundle, the places of
 * an alias that the bundler left equal hold one object again
 * (`restoreAliases`). Thus the parser finds an alias as one object where
 * the bundler wrote the same in each place. The parser tells an Operation
 * Object by identity, and one Path Item that an alias puts under two paths
 * stays one object.
 *
 * A document with no alias gets no copy, and a JSON file cannot hold an
 * alias: the bundler reads both as they are. The loader does not read a
 * document that a `transformSpec` hook returns, so the objects that such a
 * document shares stay shared.
 */
interface AliasCopies {
  /** Each copy, with the object that it is a copy of. */
  readonly originals: Map<Container, Container>;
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
 * limit is 1,559 times that number. The cost at the limit depends on the
 * place of the copies, because the bundler reads the copies too:
 *
 * - In a `default` or an `x-` value, which the bundler does not read as
 *   schemas, the loader takes about 0.5 s and the process holds about
 *   335 MB (lists of empty maps, the form with the most memory for each
 *   unit of size). A list of numbers costs 8 bytes for each entry.
 * - Where the bundler reads schemas, it walks each copy: the loader takes
 *   about 2.1 s and the process holds about 505 MB. For the same file, the
 *   bundler of `main` takes 0.3 s and 345 MB with no copy.
 *
 * A limit of 5,000,000 costs about 5.8 s and 1,400 MB in the second place.
 * A document with 7 levels of 6 aliases has a size of 1,477,998 and loads
 * in about 0.2 s. With 8 levels the size is 8,868,300, and the loader stops
 * in about 0.1 s.
 */
export const MAX_ALIAS_COPY_SIZE = 2_000_000;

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
 * The JSON Pointer of a place, for a message. A key can be as long as the
 * file, and an alias can put one long key in each map around a place. So
 * the text shows the start of a long token, and the first and the last
 * tokens of a long pointer: a pointer has about 1,200 characters at most.
 */
function pointerText(tokens: ReadonlyArray<string | number>): string {
  const [LONGEST, SHOWN] = [48, 12];
  const short = (token: string | number): string => {
    const text = String(token);
    return escapePointerFragment(text.length > LONGEST ? `${text.slice(0, LONGEST)}…` : text);
  };
  const shown =
    tokens.length > 2 * SHOWN
      ? [...tokens.slice(0, SHOWN).map(short), '…', ...tokens.slice(-SHOWN).map(short)]
      : tokens.map(short);
  return `#/${shown.join('/')}`;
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
 *
 * The walk keeps the lists and maps that it is below in a list of its own,
 * and does not call itself. The YAML parser stops a file whose text nests
 * more than 100 levels, and an alias adds the levels of the value that it
 * names: a chain of 60 aliases, each of a value with 80 levels, has 4,800
 * levels in a file of 10,000 characters.
 */
function writeOutAliases(root: unknown, copies: AliasCopies, file: string): void {
  if (!isContainer(root)) return;
  // The lists and maps of the file that have a place.
  const placed = new Set<object>();
  // The lists and maps that the walk is below. `source` is the list or the map that the walk reads, `keys` are
  // its keys (a map) and `next` is the entry that the walk is at. `standing` is what stands at the place:
  // `source`, or the copy that the walk fills. The token of a list entry is its index as a number, so a list of
  // many entries costs no string for each entry.
  const steps: Array<{
    source: Container;
    standing: Container;
    copy: boolean;
    keys: string[] | undefined;
    next: number;
  }> = [];
  // Where each list and map was in `steps` the last time the walk was below it. A value is around the place at
  // hand when `steps` still holds it there, so the walk asks one entry and does not read all of `steps`.
  const depths = new Map<Container, number>();
  /** The pointer of the place that the walk is at below the first `count` of `steps`. */
  const pointer = (count: number): string =>
    pointerText(steps.slice(0, count).map((step) => (step.keys === undefined ? step.next : step.keys[step.next]!)));
  /** Go below `value`, which stands at the place at hand. `copy` says that the walk is below a copy. */
  const start = (value: Container, copy: boolean): void => {
    const holder = depths.get(value);
    if (holder !== undefined && steps[holder]?.source === value) {
      throw new AliasWriteOutError(
        `the YAML alias at "${pointer(steps.length)}" in "${file}" names the value at "${pointer(holder)}", which holds the alias. A value that holds itself has no JSON form.`,
        'Write the value out in the place of the alias. An OpenAPI document is a tree of values.',
      );
    }
    const copied = copy || placed.has(value);
    let standing = value;
    if (copied) {
      // The walk adds the size of a copy before it makes the copy (see `MAX_ALIAS_COPY_SIZE`).
      copies.size += 1 + (Array.isArray(value) ? value.length : Object.keys(value).length);
      if (copies.size > MAX_ALIAS_COPY_SIZE) {
        throw new AliasWriteOutError(
          `the YAML aliases of the document write out to more than ${MAX_ALIAS_COPY_SIZE.toLocaleString('en-US')} list entries and map fields. The loader stopped in "${file}".`,
          'Use fewer aliases of a large value, or of a value that holds aliases. Each alias is a copy of the value and of each list and map below it.',
        );
      }
      // The copy starts with the entries of the list or the map. The walk then puts the copy of each list and
      // each map below it in its place.
      standing = Array.isArray(value) ? value.slice() : { ...value };
      copies.originals.set(standing, copies.originals.get(value) ?? value);
    } else {
      placed.add(value);
    }
    // Only a list or a map of the file can hold itself: a copy is new, and nothing in the file names it.
    if (!copies.originals.has(value)) depths.set(value, steps.length);
    steps.push({
      source: value,
      standing,
      copy: copied,
      keys: Array.isArray(value) ? undefined : Object.keys(value),
      next: 0,
    });
  };
  start(root, false);
  while (steps.length > 0) {
    const step = steps[steps.length - 1]!;
    const source = step.source as Record<string | number, unknown>;
    const count = step.keys === undefined ? (step.source as unknown[]).length : step.keys.length;
    // The next list or map below, after the scalars.
    while (step.next < count && !isContainer(source[step.keys === undefined ? step.next : step.keys[step.next]!])) {
      step.next++;
    }
    if (step.next < count) {
      start(source[step.keys === undefined ? step.next : step.keys[step.next]!] as Container, step.copy);
      continue;
    }
    // The walk read all of the list or the map. A copy goes into its place in the list or the map around it.
    steps.pop();
    const around = steps[steps.length - 1];
    if (around === undefined) break;
    if (step.standing !== step.source) {
      const key = around.keys === undefined ? around.next : around.keys[around.next]!;
      (around.standing as Record<string | number, unknown>)[key] = step.standing;
    }
    around.next++;
  }
}

/**
 * Make one object again of the values that `writeOutAliases` made copies of,
 * where the bundler left them equal (see `AliasCopies`):
 *
 * - A copy that is equal to its object is replaced by that object.
 * - The copies of one object that are equal to each other, and not to the
 *   object, are replaced by one of them: the first that the walk meets. The
 *   bundler copies the target of a `$ref` into an Operation that is an `x-`
 *   value, and it keeps the `$ref` in the aliases of that Operation under
 *   two paths. The two aliases are then one Operation Object again, as they
 *   were before the write-out, and the parser gives its body one name.
 * - A copy that is equal to no other stays. Each place then holds what the
 *   bundler gave it, as in the written-out document.
 *
 * The walk restores the lists and maps below a value before the value.
 * Equal values then hold the same objects, so one look at the entries of a
 * list or a map is the comparison (`holdsTheSame`). The equal copies of one
 * object are found by their form (`AliasForms`), and no copy is compared
 * with each other copy. Thus the walk reads each list and map of the
 * document, and each copy, a fixed number of times, and
 * `MAX_ALIAS_COPY_SIZE` bounds the copies. The groups do not depend on the
 * order of the walk. Only the choice of the copy that stands for a group
 * does, and the copies of a group are equal.
 *
 * The walk keeps the lists and maps that it is below in a list of its own,
 * and does not call itself. The bundler can nest a document deeper than the
 * file does: each `$ref` in a chain of keys of `x-` values adds two levels.
 */
function restoreAliases(document: unknown, copies: AliasCopies): void {
  if (copies.originals.size === 0 || !isContainer(document)) return;
  // Each list and map is restored one time. The bundler can put one object in two places, and it can make a
  // value that holds itself: the walk ends on both. Before `@redocly/openapi-core` 2.88.0, the bundler made such a
  // value of `Note: { x-note: { self: { $ref: '#/components/schemas/Note' } } }`. It still makes one of a `$ref` in
  // a key of an `x-` value of a Path Item in an external file, when the `$ref` names that Path Item.
  // The value is `false` while the walk is below the list or the map.
  const restored = new Map<object, boolean>();
  // For each object, the copies that differ from it: one copy for each group of equal copies, by its form.
  const kept = new Map<Container, Map<string, Container>>();
  const forms = new AliasForms();
  /** The object that stands in the place of `held`. The walk restored `held` and `original`, the object that it is a copy of. */
  const standingFor = (held: Container, original: Container | undefined): Container => {
    if (original === undefined) return held;
    let standing = original;
    if (!holdsTheSame(held, original)) {
      const groups = kept.get(original) ?? new Map<string, Container>();
      kept.set(original, groups);
      const form = forms.formOf(held);
      standing = groups.get(form) ?? held;
      groups.set(form, standing);
    }
    // A copy that another object stands for is in no place now, so the walk forgets it.
    if (standing !== held && restored.get(held) === true) restored.delete(held);
    return standing;
  };
  // The lists and maps that the walk is below, each with its keys (a map) and the entry that the walk is at.
  const steps: Array<{ holder: Container; keys: string[] | undefined; next: number }> = [];
  /** Go below `holder`, when the walk did not restore it and is not below it. */
  const start = (holder: Container): boolean => {
    if (restored.has(holder)) return false;
    const keys = Array.isArray(holder) ? undefined : Object.keys(holder);
    // A list or a map that holds no list and no map has nothing below it.
    const holdsMore = Array.isArray(holder) ? holder.some(isContainer) : keys!.some((key) => isContainer(holder[key]));
    restored.set(holder, !holdsMore);
    if (holdsMore) steps.push({ holder, keys, next: 0 });
    return holdsMore;
  };
  start(document);
  while (steps.length > 0) {
    const step = steps[steps.length - 1]!;
    const slots = step.holder as Record<string | number, unknown>;
    const count = step.keys === undefined ? (step.holder as unknown[]).length : step.keys.length;
    let wentBelow = false;
    while (step.next < count && !wentBelow) {
      const key = step.keys === undefined ? step.next : step.keys[step.next]!;
      const held = slots[key];
      if (isContainer(held)) {
        const original = copies.originals.get(held);
        // The lists and maps below `held` come first, and then those below its object.
        wentBelow = start(held) || (original !== undefined && start(original));
        if (!wentBelow) slots[key] = standingFor(held, original);
      }
      if (!wentBelow) step.next++;
    }
    if (!wentBelow) {
      restored.set(step.holder, true);
      steps.pop();
    }
  }
}

/**
 * Whether two lists, or two maps, hold the same: the same keys in the same
 * order, and under each key the same scalar or the same object.
 * `restoreAliases` asks this of values whose lists and maps below are
 * restored. For those, the answer is that of a comparison of all that the
 * two values hold.
 */
function holdsTheSame(a: Container, b: Container): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((held, index) => Object.is(held, b[index]));
  }
  const [keys, others] = [Object.keys(a), Object.keys(b)];
  if (keys.length !== others.length) return false;
  return keys.every((key, index) => key === others[index] && Object.is(a[key], b[key]));
}

/** The number of `-0` in a form, which a `Map` does not tell from `0`. */
const NEGATIVE_ZERO = Symbol('-0');

/**
 * The forms of lists and maps, for `restoreAliases`. A form is a text of
 * numbers: one for each entry of a list, and two for each field of a map
 * (the key, and what stands under it). Two values have one number when they
 * are the same object or the same scalar: `0` and `-0` are two scalars, and
 * so are `1` and `'1'`. Thus two lists, or two maps, have one form when
 * `holdsTheSame` is true for them.
 *
 * A form holds no text of the document. A string of 1,000,000 characters
 * that an alias puts in 2,000 maps is one number in the form of each map,
 * as a key and as a value. The table holds each key and each scalar itself,
 * one time, and not a copy of its text. So the table has two entries at
 * most for each unit of the size of the copies, and a form has 16
 * characters at most for each unit (see `MAX_ALIAS_COPY_SIZE`).
 */
export class AliasForms {
  private readonly numbers = new Map<unknown, number>();

  private numberOf(value: unknown): number {
    const known = Object.is(value, -0) ? NEGATIVE_ZERO : value;
    let number = this.numbers.get(known);
    if (number === undefined) {
      number = this.numbers.size;
      this.numbers.set(known, number);
    }
    return number;
  }

  /** The form of a list or a map: `[1,2]` for a list, and `{1:2,3:4}` for a map. */
  formOf(value: unknown[] | Record<string, unknown>): string {
    if (Array.isArray(value)) return `[${value.map((held) => this.numberOf(held)).join(',')}]`;
    return `{${Object.keys(value)
      .map((key) => `${this.numberOf(key)}:${this.numberOf(value[key])}`)
      .join(',')}}`;
  }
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

/**
 * Call `visit` on every object under `node`, each once: a node that stands
 * in two places is visited once. The walk keeps what is left in a list of
 * its own and does not call itself, so the number of levels of the document
 * has no limit here.
 */
function walkObjects(node: unknown, visit: (object: Record<string, unknown>) => void): void {
  const seen = new WeakSet<object>();
  const left: unknown[] = [node];
  while (left.length > 0) {
    const next = left.pop();
    if (typeof next !== 'object' || next === null || seen.has(next)) continue;
    seen.add(next);
    if (!Array.isArray(next)) visit(next as Record<string, unknown>);
    for (const held of Array.isArray(next) ? next : Object.values(next)) left.push(held);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
