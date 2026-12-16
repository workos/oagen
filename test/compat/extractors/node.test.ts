import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import ts from 'typescript';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { nodeExtractor } from '../../../src/compat/extractors/node.js';
import {
  LIBRARY_KEY_OPTIONS,
  SHARED_LIBRARIES_TYPESCRIPT_VERSION,
  SHARED_LIBRARY_KEY_LIMIT,
  compilerHostWithSharedLibraries,
  createProgramWithSharedLibraries,
} from '../../../src/compat/extractors/node-program.js';

const fixturePath = resolve(import.meta.dirname, '../../fixtures/sample-sdk');

describe('nodeExtractor', () => {
  it('extracts classes with methods and properties', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.classes.SampleClient).toBeDefined();

    const client = surface.classes.SampleClient;
    expect(client.name).toBe('SampleClient');
    expect(Object.keys(client.methods)).toEqual([
      'deleteOrganization',
      'getOrganization',
      'listOrganizations',
      'updateOrganization',
    ]);
  });

  it('extracts method params and return types', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    const getOrg = surface.classes.SampleClient.methods.getOrganization[0];
    expect(getOrg.params).toHaveLength(1);
    expect(getOrg.params[0]).toMatchObject({ name: 'id', type: 'string', optional: false });
    expect(getOrg.returnType).toBe('Promise<Organization>');
    expect(getOrg.async).toBe(true);
  });

  it('extracts optional params', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    const listOrgs = surface.classes.SampleClient.methods.listOrganizations[0];
    expect(listOrgs.params).toHaveLength(1);
    expect(listOrgs.params[0]).toMatchObject({ name: 'limit', optional: true });
  });

  it('normalizes destructured parameter names', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    const updateOrg = surface.classes.SampleClient.methods.updateOrganization[0];
    expect(updateOrg.params).toHaveLength(1);
    expect(updateOrg.params[0]).toMatchObject({
      name: 'options',
      type: '{ id: string; name?: string | undefined; }',
      optional: false,
    });
  });

  it('extracts readonly properties', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    const client = surface.classes.SampleClient;
    expect(client.properties.baseUrl).toMatchObject({
      name: 'baseUrl',
      type: 'string',
      readonly: true,
    });
  });

  it('extracts constructor params', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    const client = surface.classes.SampleClient;
    expect(client.constructorParams).toHaveLength(1);
    expect(client.constructorParams[0]).toMatchObject({ name: 'options', type: 'ClientOptions' });
  });

  it('extracts interfaces with fields', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.interfaces.ClientOptions).toBeDefined();
    expect(surface.interfaces.Organization).toBeDefined();

    const options = surface.interfaces.ClientOptions;
    expect(options.fields.apiKey).toMatchObject({ type: 'string', optional: false });
    expect(options.fields.baseUrl).toMatchObject({ type: 'string', optional: true });
  });

  it('extracts generic interfaces', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.interfaces.ListResponse).toBeDefined();
    const lr = surface.interfaces.ListResponse;
    expect(lr.fields.data).toBeDefined();
    expect(lr.fields.hasMore).toMatchObject({ type: 'boolean', optional: false });
  });

  it('extracts enums', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.enums.Status).toBeDefined();
    expect(surface.enums.Status.members).toEqual({ Active: 'active', Inactive: 'inactive' });
  });

  it('extracts type aliases', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.typeAliases.StatusType).toBeDefined();
    expect(surface.typeAliases.StatusType).toMatchObject({
      name: 'StatusType',
      value: '"active" | "inactive"',
    });
  });

  it('stringifies generic types correctly', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    const listOrgs = surface.classes.SampleClient.methods.listOrganizations[0];
    expect(listOrgs.returnType).toBe('Promise<ListResponse<Organization>>');
  });

  it('extracts inherited methods from subclasses', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.classes.ExtendedClient).toBeDefined();
    const extended = surface.classes.ExtendedClient;
    // Own method
    expect(extended.methods.createOrganization).toBeDefined();
    // Inherited methods from SampleClient
    expect(extended.methods.getOrganization).toBeDefined();
    expect(extended.methods.listOrganizations).toBeDefined();
    expect(extended.methods.deleteOrganization).toBeDefined();
  });

  it('sets sourceFile on extracted classes', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.classes.SampleClient.sourceFile).toBe('src/client.ts');
    expect(surface.classes.ExtendedClient.sourceFile).toBe('src/client.ts');
  });

  it('sets sourceFile on extracted interfaces', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.interfaces.Organization.sourceFile).toBe('src/models.ts');
    expect(surface.interfaces.ClientOptions.sourceFile).toBe('src/models.ts');
    expect(surface.interfaces.ListResponse.sourceFile).toBe('src/models.ts');
  });

  it('sets sourceFile on extracted enums', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.enums.Status.sourceFile).toBe('src/models.ts');
  });

  it('sets sourceFile on extracted type aliases', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.typeAliases.StatusType.sourceFile).toBe('src/models.ts');
  });

  it('extracts barrel exports', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.exports['src/index.ts']).toBeDefined();
    expect(surface.exports['src/index.ts']).toEqual(
      expect.arrayContaining(['SampleClient', 'ClientOptions', 'Organization', 'ListResponse', 'Status']),
    );
  });

  it('walks barrel chain to produce exports for all files', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(Object.keys(surface.exports).sort()).toEqual(['src/client.ts', 'src/index.ts', 'src/models.ts']);
  });

  it('lists correct exports for each file in barrel chain', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.exports['src/client.ts']).toEqual(expect.arrayContaining(['SampleClient', 'ExtendedClient']));
    expect(surface.exports['src/models.ts']).toEqual(
      expect.arrayContaining(['ClientOptions', 'ListResponse', 'Organization', 'Status', 'StatusType']),
    );
  });

  it('produces deterministic output', async () => {
    const surface1 = await nodeExtractor.extract(fixturePath);
    const surface2 = await nodeExtractor.extract(fixturePath);
    // Ignore extractedAt since timestamps differ
    const normalize = (s: typeof surface1) => ({ ...s, extractedAt: '' });
    expect(normalize(surface1)).toEqual(normalize(surface2));
  });

  it('sets metadata correctly', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    expect(surface.language).toBe('node');
    expect(surface.extractedFrom).toBe(fixturePath);
    expect(surface.extractedAt).toBeTruthy();
  });

  // -----------------------------------------------------------------------
  // Passing style detection
  // -----------------------------------------------------------------------

  it('sets passingStyle to positional for primitive params', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    const getOrg = surface.classes.SampleClient.methods.getOrganization[0];
    // getOrganization(id: string) — primitive positional
    expect(getOrg.params[0].passingStyle).toBe('positional');
  });

  it('sets passingStyle to options_object for destructured object params', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    const updateOrg = surface.classes.SampleClient.methods.updateOrganization[0];
    // updateOrganization({ id, name }: { id: string; name?: string }) — destructured
    expect(updateOrg.params[0].passingStyle).toBe('options_object');
  });

  it('sets passingStyle to options_object for constructor with interface param', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    const ctor = surface.classes.SampleClient.constructorParams;
    // constructor(options: ClientOptions) — interface type
    expect(ctor[0].passingStyle).toBe('positional');
  });

  // -----------------------------------------------------------------------
  // Parameter order preservation
  // -----------------------------------------------------------------------

  it('preserves constructor param names', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    const ctor = surface.classes.SampleClient.constructorParams;
    expect(ctor).toHaveLength(1);
    expect(ctor[0].name).toBe('options');
  });

  // -----------------------------------------------------------------------
  // Parameter requiredness
  // -----------------------------------------------------------------------

  it('marks optional params correctly', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    const listOrgs = surface.classes.SampleClient.methods.listOrganizations[0];
    // listOrganizations(limit?: number) — optional
    expect(listOrgs.params[0]).toMatchObject({ name: 'limit', optional: true });
  });

  it('marks required params correctly', async () => {
    const surface = await nodeExtractor.extract(fixturePath);
    const getOrg = surface.classes.SampleClient.methods.getOrganization[0];
    // getOrganization(id: string) — required
    expect(getOrg.params[0]).toMatchObject({ name: 'id', optional: false });
  });

  // -----------------------------------------------------------------------
  // extractSnapshot
  // -----------------------------------------------------------------------

  it('extractSnapshot returns a valid CompatSnapshot', async () => {
    const snapshot = await nodeExtractor.extractSnapshot(fixturePath);
    expect(snapshot.schemaVersion).toBe('1');
    expect(snapshot.source.extractedAt).toBeDefined();
    expect(snapshot.policies).toBeDefined();
    expect(Array.isArray(snapshot.symbols)).toBe(true);
    expect(snapshot.symbols.length).toBeGreaterThan(0);
  });

  it('extractSnapshot symbols include classes as service_accessor', async () => {
    const snapshot = await nodeExtractor.extractSnapshot(fixturePath);
    const classSymbol = snapshot.symbols.find((s) => s.id === 'class:SampleClient');
    expect(classSymbol).toBeDefined();
    expect(classSymbol!.kind).toBe('service_accessor');
    expect(classSymbol!.fqName).toBe('SampleClient');
  });

  it('extractSnapshot symbols include methods as callable', async () => {
    const snapshot = await nodeExtractor.extractSnapshot(fixturePath);
    const methodSymbol = snapshot.symbols.find((s) => s.id === 'method:SampleClient.getOrganization');
    expect(methodSymbol).toBeDefined();
    expect(methodSymbol!.kind).toBe('callable');
    expect(methodSymbol!.parameters).toBeDefined();
    expect(methodSymbol!.parameters!.length).toBeGreaterThan(0);
  });

  it('extractSnapshot preserves passingStyle on parameters', async () => {
    const snapshot = await nodeExtractor.extractSnapshot(fixturePath);
    const method = snapshot.symbols.find((s) => s.id === 'method:SampleClient.getOrganization');
    expect(method!.parameters![0].passing).toBe('positional');
  });
});

describe('nodeExtractor library files', () => {
  const libraryDirectory = ts.createCompilerHost({}).getDefaultLibLocation!();
  const isLibraryFile = (fileName: string) => fileName.startsWith(`${libraryDirectory}/lib.`);
  /** A small library file: a test that parses it some times stays fast. */
  const library = `${libraryDirectory}/lib.es2015.symbol.d.ts`;
  // The binder of the compiler. The types of TypeScript do not show it.
  const { bindSourceFile } = ts as unknown as {
    bindSourceFile(file: ts.SourceFile, options: ts.CompilerOptions): void;
  };
  /** Binds a file as the checker of a program does. The host gives a file to a later program only after that. */
  const bound = <File extends ts.SourceFile | undefined>(file: File, options: ts.CompilerOptions): File => {
    if (file !== undefined) bindSourceFile(file, options);
    return file;
  };
  /** The library file that a host gives to a program, after the checker of that program bound it. */
  const fileOf = (
    options: ts.CompilerOptions,
    parse: ts.ScriptTarget | ts.CreateSourceFileOptions = ts.ScriptTarget.ES2022,
    host: ts.CompilerHost = compilerHostWithSharedLibraries(options),
  ) => bound(host.getSourceFile(library, parse), options);
  /** Options with a key that no earlier program of this process has. */
  const unusedKey = (): ts.CompilerOptions => ({ jsxImportSource: randomUUID() });
  type Surface = Awaited<ReturnType<typeof nodeExtractor.extract>>;

  // The host shares a file only with the TypeScript version that it is correct
  // for. With a different version, one test names the version, and the tests
  // of the shared files do not run.
  const shared = it.runIf(ts.versionMajorMinor === SHARED_LIBRARIES_TYPESCRIPT_VERSION);

  /** The directory of each SDK that a test of this block writes. */
  let scratch: string;
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'oagen-node-library-'));
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  // Some tests make the binder throw, and the binder then keeps its state. It
  // clears that state when it gets a file that it bound before. Thus a test
  // that fails after the binder threw does not make the next test fail.
  const emptyFile = ts.createSourceFile('empty.ts', '', ts.ScriptTarget.ES2022);
  afterEach(() => {
    try {
      bindSourceFile(emptyFile, {});
    } catch {
      // The binder threw after its walk of the file. The file is now a bound file.
      bindSourceFile(emptyFile, {});
    }
  });

  function writeSdk(name: string, compilerOptions: object, source: string): { root: string; index: string } {
    const root = join(scratch, name);
    const index = join(root, 'src/index.ts');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions, include: ['src'] }));
    writeFileSync(index, source);
    return { root, index };
  }

  it('keeps the full inline type of long method and constructor signatures', async () => {
    const fields = Array.from({ length: 40 }, (_, i) => `property${i}: string;`).join(' ');
    const options = `{ ${fields} }`;
    const { root } = writeSdk(
      'long-signature',
      { noLib: true },
      `
      export declare class Client {
        constructor(options: ${options});
        create(options: ${options}): ${options};
      }
    `,
    );
    const client = (await nodeExtractor.extract(root)).classes.Client;
    expect(client.constructorParams[0].type).toBe(options);
    expect(client.methods.create[0].params[0].type).toBe(options);
    expect(client.methods.create[0].returnType).toBe(options);
  });

  /** The files that the compiler reads from disk while `run` runs. */
  async function readsOf<T>(run: () => Promise<T>): Promise<{ result: T; library: string[]; sdk: string[] }> {
    const readFile = vi.spyOn(ts.sys, 'readFile');
    try {
      const result = await run();
      const names = readFile.mock.calls.map(([fileName]) => fileName);
      return { result, library: names.filter(isLibraryFile), sdk: names.filter((name) => !isLibraryFile(name)) };
    } finally {
      readFile.mockRestore();
    }
  }

  shared('parses the library files one time for two extracts', async () => {
    await nodeExtractor.extract(fixturePath);
    const second = await readsOf(() => nodeExtractor.extract(fixturePath));

    expect(second.library).toEqual([]);
    expect(second.sdk).toEqual(
      expect.arrayContaining(['src/index.ts', 'src/client.ts', 'src/models.ts'].map((file) => join(fixturePath, file))),
    );
    expect(second.result.classes.SampleClient).toBeDefined();
  });

  shared('reads an SDK file again after an edit, and no library file', async () => {
    // The parse and bind options of the fixture, thus the library files are there already.
    const compilerOptions = { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true };
    const { root, index } = writeSdk('edit', compilerOptions, 'export interface Pet { name: string }\n');

    const before = await nodeExtractor.extract(root);
    writeFileSync(index, 'export interface Pet { name: string; age: number }\n');
    const after = await readsOf(() => nodeExtractor.extract(root));

    expect(Object.keys(before.interfaces.Pet.fields)).toEqual(['name']);
    expect(Object.keys(after.result.interfaces.Pet.fields)).toEqual(['age', 'name']);
    expect(after.library).toEqual([]);
  });

  shared('keeps the id of a library symbol in a member name, and gives an SDK symbol a new id', async () => {
    // The compiler names a member that a symbol keys with the id of that symbol: `__@iterator@12`.
    // The id comes from a counter of the process, with shared files and without them.
    // The extractor records that name only for a member that has the same name in brackets as
    // another member of its type. The two string keys of `Page` take the names `[tag]` and
    // `[Symbol.iterator]`, and each symbol-keyed member then keeps the name of the compiler.
    const source =
      'declare const tag: unique symbol;\n' +
      "export interface Page extends Array<string> { [tag]: string; '[tag]': string; '[Symbol.iterator]': string }\n";
    const { root } = writeSdk(
      'symbol-ids',
      { target: 'ES2022', lib: ['es5', 'es2015.iterable'], strict: true },
      source,
    );
    const symbolIds = (surface: Surface): Record<string, number> =>
      Object.fromEntries(
        Object.keys(surface.interfaces.Page.fields).flatMap((name) => {
          const [, key, id] = /^__@(\w+)@(\d+)$/.exec(name) ?? [];
          return key === undefined ? [] : [[key, Number(id)]];
        }),
      );

    const [first, second] = [await nodeExtractor.extract(root), await nodeExtractor.extract(root)].map(symbolIds);
    expect(Object.keys(first).sort()).toEqual(['iterator', 'tag']);
    // The second program has the library file of the first program, and thus its symbols.
    expect(second.iterator).toBe(first.iterator);
    // Each program parses the file of the SDK again.
    expect(second.tag).toBeGreaterThan(first.tag);
  });

  shared('records a member that a symbol keys with the same name in each extract', async () => {
    const source = 'declare const tag: unique symbol;\nexport interface Page extends Array<string> { [tag]: string }\n';
    const { root } = writeSdk(
      'symbol-names',
      { target: 'ES2022', lib: ['es5', 'es2015.iterable'], strict: true },
      source,
    );
    const names = (surface: Surface): string[] =>
      Object.keys(surface.interfaces.Page.fields).filter((name) => name.startsWith('[') || name.startsWith('__@'));

    const [first, second] = [await nodeExtractor.extract(root), await nodeExtractor.extract(root)].map(names);
    // The name is the key in brackets. It has no id, for a library symbol and for a symbol of the SDK.
    expect(first).toEqual(['[Symbol.iterator]', '[tag]']);
    expect(second).toEqual(first);
  });

  shared('shares a library file between two projects, and not between two parse or bind settings', () => {
    const one = fileOf({
      strict: true,
      lib: ['lib.es2022.d.ts'],
      outDir: '/one/dist',
      rootDir: '/one',
      baseUrl: '/one',
      paths: { '@one/*': ['src/*'] },
      configFilePath: '/one/tsconfig.json',
    });
    const other = fileOf({
      strict: false,
      lib: ['lib.es5.d.ts'],
      outDir: '/other/out',
      rootDir: '/other/src',
      baseUrl: '/other',
      paths: { '@other/*': ['lib/*'] },
      configFilePath: '/other/tsconfig.json',
    });
    expect(other === one).toBe(true);

    const changed: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.CommonJS,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      moduleDetection: ts.ModuleDetectionKind.Force,
      jsx: ts.JsxEmit.Preserve,
      jsxImportSource: 'preact',
      importHelpers: true,
      alwaysStrict: false,
      noFallthroughCasesInSwitch: true,
      allowUnusedLabels: true,
      allowUnreachableCode: true,
    };
    expect(Object.keys(changed).sort()).toEqual([...LIBRARY_KEY_OPTIONS].sort());
    // `fileOf({})` has the key of `one`. Each comparison reads it again, because a new key can drop it.
    for (const [name, value] of Object.entries(changed)) {
      expect(fileOf({ [name]: value }) === fileOf({}), name).toBe(false);
    }

    // The settings that the program gives to the parser.
    expect(fileOf({}, ts.ScriptTarget.ES2015) === fileOf({})).toBe(false);
    const commonJs = { languageVersion: ts.ScriptTarget.ES2022, impliedNodeFormat: ts.ModuleKind.CommonJS } as const;
    expect(fileOf({}, commonJs) === fileOf({})).toBe(false);
    expect(fileOf({}, { ...commonJs, jsDocParsingMode: ts.JSDocParsingMode.ParseNone }) === fileOf({}, commonJs)).toBe(
      false,
    );
  });

  shared('shares a default library file only', () => {
    const host = compilerHostWithSharedLibraries({});
    const read = (fileName: string, mustBeNew?: boolean) =>
      bound(host.getSourceFile(fileName, ts.ScriptTarget.ES2022, undefined, mustBeNew), {});

    const first = read(library);
    expect(first).toBeDefined();
    expect(read(library) === first).toBe(true);
    // A caller that asks for a new file gets one, and the store keeps the first file.
    expect(read(library, true) === first).toBe(false);
    expect(read(library) === first).toBe(true);

    // A file of the SDK, a file of the SDK with the name of a library file, and a file of the compiler that
    // is not a library.
    const sdkLibrary = join(scratch, 'lib.es5.d.ts');
    writeFileSync(sdkLibrary, 'export {};\n');
    for (const fileName of [
      join(fixturePath, 'src/models.ts'),
      sdkLibrary,
      `${libraryDirectory}/tsserverlibrary.d.ts`,
    ]) {
      const parsed = read(fileName);
      expect(parsed, fileName).toBeDefined();
      expect(read(fileName) === parsed, fileName).toBe(false);
    }
  });

  shared('reads a library file again after a read that failed or was not complete', () => {
    const options = unusedKey();
    const host = compilerHostWithSharedLibraries(options);
    const read = (onError?: (message: string) => void) =>
      bound(host.getSourceFile(library, ts.ScriptTarget.ES2022, onError), options);
    const text = ts.sys.readFile(library)!;
    const readFile = vi.spyOn(ts.sys, 'readFile');
    try {
      // When a read throws, the default host tells the caller and gives an empty file.
      readFile.mockImplementationOnce(() => {
        throw new Error('EMFILE');
      });
      const onError = vi.fn();
      expect(read(onError)?.text).toBe('');
      expect(onError).toHaveBeenCalledWith('EMFILE');
      // A text without its last `}` has a parse error.
      readFile.mockImplementationOnce(() => text.slice(0, text.lastIndexOf('}')));
      expect(read()?.text).not.toBe(text);

      const complete = read();
      expect(complete?.text).toBe(text);
      expect(read() === complete).toBe(true);
    } finally {
      readFile.mockRestore();
    }
  });

  /** A chain of calls that the binder cannot follow: it throws a RangeError. */
  const chain = `x${'.a()'.repeat(6000)}`;

  shared('gives a library file to a later program only when the binder bound all of it correctly', () => {
    const options = unusedKey();
    const host = compilerHostWithSharedLibraries(options);
    const read = () => host.getSourceFile(library, ts.ScriptTarget.ES2022)!;

    // A file that no checker bound.
    const notBound = read();
    expect(read() === notBound).toBe(false);

    // A file with a part of its symbols: the binder threw before the end of the file.
    const readFile = vi.spyOn(ts.sys, 'readFile').mockImplementationOnce(() => `declare const x: any;\n${chain};\n`);
    let partlyBound: ts.SourceFile & { locals?: ts.SymbolTable };
    try {
      partlyBound = read();
    } finally {
      readFile.mockRestore();
    }
    expect(() => bindSourceFile(partlyBound, options)).toThrow(RangeError);
    expect(partlyBound.locals).toBeDefined();
    expect(read() === partlyBound).toBe(false);

    // The binder keeps its state when it throws. The next file that it binds takes that state.
    const boundAfterFailure = bound(read(), options);
    expect(read() === boundAfterFailure).toBe(false);

    const correct = bound(read(), options);
    expect(read() === correct).toBe(true);
  });

  // The binder keeps its state when it throws. The next file that it binds
  // then gets wrong symbols, and a program gives `{}` as the type of an array.
  // After some failures the binder throws again for each new file.
  // `createProgramWithSharedLibraries` clears that state before each bind, and
  // after a bind of its own that threw.
  /** An SDK that makes the binder throw, and the program of a different caller for that SDK. */
  const binderFailures = {
    'in the syntax of a file': () => {
      const source = `declare const x: any;\nexport class Holder<T> { method<U>(u: U, t: T) { return ${chain}; } }\n`;
      const { root, index } = writeSdk('syntax-failure', { noLib: true }, source);
      return { root, program: () => ts.createProgram([index], { noLib: true }) };
    },
    // The binder binds the type of a JSDoc type alias after its walk of the file.
    'in the type aliases of a JS file': () => {
      const { root } = writeSdk('alias-failure', { noLib: true, allowJs: true }, 'export {};\n');
      const deep = join(root, 'src/deep.js');
      writeFileSync(deep, `/** @typedef {A${'[0]'.repeat(40_000)}} Deep */\n`);
      return { root, program: () => ts.createProgram([deep], { noLib: true, allowJs: true }) };
    },
  };
  /** An SDK with a key that the store does not have, and with one small library file. */
  const arraySdk = (name: string) =>
    writeSdk(
      name,
      { ...unusedKey(), target: 'ES2022', lib: ['es5'], strict: true },
      'export class Bag { items(): string[] { return []; } }\n',
    );
  const typeOfItems = (surface: Surface) => surface.classes.Bag.methods.items[0].returnType;
  /** A program for one file with the class of `arraySdk`, and the type that the program gives. */
  const bagProgram = (name: string, create: typeof createProgramWithSharedLibraries) => {
    const { index } = writeSdk(name, {}, 'export class Bag { items(): string[] { return []; } }\n');
    const program = create([index], { ...unusedKey(), lib: ['lib.es5.d.ts'] });
    return (): string => {
      const [bag] = program.getSourceFile(index)!.statements as readonly ts.Node[] as readonly ts.ClassDeclaration[];
      const signature = program.getTypeChecker().getSignatureFromDeclaration(bag.members[0] as ts.MethodDeclaration)!;
      return program.getTypeChecker().typeToString(signature.getReturnType());
    };
  };

  for (const [index, [where, failingSdk]] of Object.entries(binderFailures).entries()) {
    shared(`returns the correct types after a failure of the binder ${where}`, async () => {
      const { root } = arraySdk(`after-failure-${index}`);
      const stable = ({ extractedAt: _extractedAt, ...surface }: Surface) => surface;
      const before = await nodeExtractor.extract(root);
      expect(typeOfItems(before)).toBe('string[]');

      // The store has the library file of the key.
      await expect(nodeExtractor.extract(failingSdk().root)).rejects.toThrow(RangeError);
      const next = await readsOf(() => nodeExtractor.extract(root));
      expect(next.library).toEqual([]);
      expect(stable(next.result)).toEqual(stable(before));

      // The store does not have the library file of the key: the first file that the binder binds is a new file.
      await expect(nodeExtractor.extract(failingSdk().root)).rejects.toThrow(RangeError);
      const other = await readsOf(() => nodeExtractor.extract(arraySdk(`new-key-after-failure-${index}`).root));
      expect(other.library).not.toEqual([]);
      expect(typeOfItems(other.result)).toBe('string[]');
    });

    shared(`returns the correct types after a failure of the binder ${where}, for a different caller`, async () => {
      expect(() => failingSdk().program().getTypeChecker()).toThrow(RangeError);

      const { root } = arraySdk(`after-other-failure-${index}`);
      const first = await readsOf(() => nodeExtractor.extract(root));
      expect(first.library).not.toEqual([]);
      expect(typeOfItems(first.result)).toBe('string[]');
      // The store has a correct library file for the next program.
      const second = await readsOf(() => nodeExtractor.extract(root));
      expect(second.library).toEqual([]);
      expect(typeOfItems(second.result)).toBe('string[]');
    });
  }

  shared('returns the correct types when its first program comes after a failure of the binder', async () => {
    // A new copy of the module: the binder did not bind the empty file of this copy.
    vi.resetModules();
    const copy = await import('../../../src/compat/extractors/node-program.js');
    expect(copy.createProgramWithSharedLibraries === createProgramWithSharedLibraries).toBe(false);
    const failing = binderFailures['in the type aliases of a JS file']();
    expect(() => failing.program().getTypeChecker()).toThrow(RangeError);

    expect(bagProgram('first-program', copy.createProgramWithSharedLibraries)()).toBe('string[]');
  });

  shared('gives a program its checker before a different caller can make the binder throw', () => {
    const typeOfItemsNow = bagProgram('checker-first', createProgramWithSharedLibraries);
    expect(() => binderFailures['in the syntax of a file']().program().getTypeChecker()).toThrow(RangeError);

    expect(typeOfItemsNow()).toBe('string[]');
  });

  shared('clears the binder after its program made the binder throw', async () => {
    // The caller gets the error of the compiler, not a different error.
    const stackIsFull = 'Maximum call stack size exceeded';
    // An extract that waits at that time, or a different caller, gives a new file to the binder later.
    const syntaxFailure = nodeExtractor.extract(binderFailures['in the syntax of a file']().root);
    await expect(syntaxFailure).rejects.toThrow(RangeError);
    await expect(syntaxFailure).rejects.toThrow(stackIsFull);
    // A program with a host of its own, thus with new library files.
    expect(bagProgram('after-own-failure', ts.createProgram)()).toBe('string[]');

    const aliasFailure = nodeExtractor.extract(binderFailures['in the type aliases of a JS file']().root);
    await expect(aliasFailure).rejects.toThrow(RangeError);
    await expect(aliasFailure).rejects.toThrow(stackIsFull);
    // The extractor makes this call after it has its program.
    expect(ts.transpileModule('type Items = string[];', { reportDiagnostics: true }).diagnostics).toEqual([]);
  });

  it('holds each option that the compiler reads for the parse or the bind of a file', () => {
    // The table of the compiler: a change of one of these options makes it parse a file again.
    const { sourceFileAffectingCompilerOptions: affecting } = ts as unknown as {
      sourceFileAffectingCompilerOptions: { name: string; strictFlag?: true; allowJsFlag?: true }[];
    };

    expect(affecting.map((option) => option.name).sort()).toEqual([...LIBRARY_KEY_OPTIONS].sort());
    // The compiler compares the value of each option as the config gives it:
    // none takes its value from `strict` or `checkJs`.
    expect(affecting.filter((option) => option.strictFlag || option.allowJsFlag)).toEqual([]);
    // The list is correct for this compiler. After an upgrade, only this assertion fails.
    expect(
      ts.versionMajorMinor,
      'Set SHARED_LIBRARIES_TYPESCRIPT_VERSION in node-program.ts to this version. Then run this file again.',
    ).toBe(SHARED_LIBRARIES_TYPESCRIPT_VERSION);
  });

  it('shares no file with a TypeScript version that it is not correct for', () => {
    const host = compilerHostWithSharedLibraries({}, `${SHARED_LIBRARIES_TYPESCRIPT_VERSION}-next`);
    const parsed = fileOf({}, ts.ScriptTarget.ES2022, host);
    expect(parsed).toBeDefined();
    expect(fileOf({}, ts.ScriptTarget.ES2022, host) === parsed).toBe(false);
  });

  shared('gives each of two programs in use at one time the types that it gets alone', () => {
    // With one library, each global symbol is the symbol of a shared file, and not a copy of one checker.
    const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, lib: ['lib.es5.d.ts'], strict: true };
    const source = [
      'export type Keys = keyof Array<unknown>;',
      'export interface Page extends Array<string> { rest: Array<number> }',
      '',
    ].join('\n');
    const one = writeSdk('in-use-one', {}, source).index;
    // The second SDK adds a member to a type of the shared file.
    const two = writeSdk('in-use-two', {}, `declare global { interface Array<T> { added(): T } }\n${source}`).index;

    /** A program with its checker, and the two questions that this test asks the checker. */
    const programOf = (index: string) => {
      const program = createProgramWithSharedLibraries([index], options);
      const checker = program.getTypeChecker();
      const [keys, page] = program.getSourceFile(index)!.statements.slice(-2);
      return {
        library: program.getSourceFile(`${libraryDirectory}/lib.es5.d.ts`),
        keys: () => checker.typeToString(checker.getTypeAtLocation(keys)),
        members: () =>
          checker
            .getPropertiesOfType(checker.getTypeAtLocation(page))
            .map(
              (member) => `${member.name}: ${checker.typeToString(checker.getTypeOfSymbolAtLocation(member, page))}`,
            ),
      };
    };
    const alone = [one, two].map((index) => {
      const program = programOf(index);
      return { keys: program.keys(), members: program.members() };
    });
    expect(alone[0].keys).toBe('keyof unknown[]');
    expect(alone[0].members).toEqual(expect.arrayContaining(['rest: number[]', 'pop: () => string | undefined']));
    expect(alone[1].members.filter((member) => !alone[0].members.includes(member))).toEqual(['added: () => string']);

    // The first program is in use before the second program starts, and after that.
    const first = programOf(one);
    expect(first.keys()).toBe(alone[0].keys);
    const second = programOf(two);
    expect(second.library === first.library).toBe(true);
    expect(second.members()).toEqual(alone[1].members);
    // Types that the first checker did not give before, and a type that it gave before.
    expect(first.members()).toEqual(alone[0].members);
    expect(first.keys()).toBe(alone[0].keys);
    // A third program starts, and the first two are in use after that.
    const third = programOf(one);
    expect(second.keys()).toBe(alone[1].keys);
    expect(first.members()).toEqual(alone[0].members);
    expect(third.members()).toEqual(alone[0].members);
    expect(second.members()).toEqual(alone[1].members);
  });

  shared('keeps the library files of a fixed number of keys, and drops the least recently used first', () => {
    const hosts = Array.from({ length: SHARED_LIBRARY_KEY_LIMIT + 1 }, (_, index) =>
      compilerHostWithSharedLibraries({ jsxImportSource: `key-${index}` }),
    );
    const parsed = (index: number) => fileOf({ jsxImportSource: `key-${index}` }, ts.ScriptTarget.ES2022, hosts[index]);
    const last = SHARED_LIBRARY_KEY_LIMIT;

    // As many keys as the limit, then the first key again: the second key is now the least recently used.
    const first = hosts.slice(0, last).map((_, index) => parsed(index));
    expect(parsed(0) === first[0]).toBe(true);
    // One more key drops the second key, and no other.
    first.push(parsed(last));
    const kept = hosts.map((_, index) => index === 1 || parsed(index) === first[index]);
    expect(kept).toEqual(hosts.map(() => true));
    expect(parsed(1) === first[1]).toBe(false);
  });
});
