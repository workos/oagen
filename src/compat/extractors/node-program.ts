import ts from 'typescript';

/**
 * The compiler options that the parse and the bind of a source file read.
 * TypeScript marks them `affectsSourceFile` or `affectsBindDiagnostics`, and
 * parses a file again for the next program when one of them changes. An
 * option that only names a project, such as `outDir`, `rootDir`, `baseUrl` or
 * `paths`, is not one of them.
 */
export const LIBRARY_KEY_OPTIONS = [
  'target',
  'module',
  'moduleResolution',
  'moduleDetection',
  'jsx',
  'jsxImportSource',
  'importHelpers',
  'alwaysStrict',
  'noFallthroughCasesInSwitch',
  'allowUnusedLabels',
  'allowUnreachableCode',
] as const satisfies readonly (keyof ts.CompilerOptions)[];

/**
 * The TypeScript version that this module is correct for. The module uses
 * internals of the compiler: the options in `LIBRARY_KEY_OPTIONS`, and the
 * mark that the binder puts on a file that it bound to the end. It also needs
 * a checker that does not change a file of a different program. With a
 * different version, the host shares no file.
 *
 * After an upgrade to a new minor version of TypeScript, the test "holds each
 * option that the compiler reads" fails. It compares the list with the table
 * of the compiler first. If only the version is different, set this constant
 * to the new version. Then run the tests of this module again.
 *
 * `clearBinder` does not look at the version. It needs a binder that clears
 * its state for a file that it bound before. The tests with a failure in the
 * binder fail when a version does not do that.
 */
export const SHARED_LIBRARIES_TYPESCRIPT_VERSION: string = '6.0';

/**
 * The number of keys that keep their library files. A run of the CLI uses one
 * key. The second key is for a process that alternates between two sets of
 * options, as some test files do. The files of one key use approximately
 * 40 MB of heap, and 60 MB when a program names each library.
 */
export const SHARED_LIBRARY_KEY_LIMIT = 2;

// Fields that the compiler has at run time. The types of TypeScript do not show them.
type LibraryFile = ts.SourceFile & { parseDiagnostics?: readonly unknown[]; classifiableNames?: ReadonlySet<unknown> };

/**
 * The parsed library files (`lib.*.d.ts`) of each key, for the next program
 * of this process. A program with a host of its own parses and binds 60 to
 * 80 library files again. That is most of the time of a small program. The
 * first key is the least recently used key.
 */
const libraryFilesOfKey = new Map<string, Map<string, LibraryFile>>();

function libraryFilesFor(key: string): Map<string, LibraryFile> {
  const files = libraryFilesOfKey.get(key) ?? new Map<string, LibraryFile>();
  // A map keeps the order of the first `set` of a key. The key moves to the end.
  libraryFilesOfKey.delete(key);
  libraryFilesOfKey.set(key, files);
  if (libraryFilesOfKey.size > SHARED_LIBRARY_KEY_LIMIT) {
    const [leastRecentlyUsed] = libraryFilesOfKey.keys();
    libraryFilesOfKey.delete(leastRecentlyUsed);
  }
  return files;
}

/**
 * A compiler host that reads each file as the default host does. It gives one
 * library file to each program that parses and binds that file the same.
 *
 * A key holds the value of each option in `LIBRARY_KEY_OPTIONS`. It also
 * holds the three settings that the program gives to the parser: the language
 * version, the module format and the JSDoc mode. The compiler binds a file
 * one time only. Thus two programs that bind a file differently must not
 * share it.
 *
 * A later program gets a stored file only when the binder bound all of that
 * file correctly. The binder gives a file its classifiable names when it
 * comes to the end of the file. A file without them has no symbols, or only a
 * part of them, because the binder threw. The binder also keeps its state
 * when it throws, and the next file that it binds then gets wrong symbols and
 * a parent. A correct source file has no parent. The host reads a file again
 * when the stored file is not correct.
 *
 * Two programs can use one file at the same time, and in each order. A
 * program writes the names of a file and the package of the file on it. They
 * are the same in each program. The language service of TypeScript shares
 * files between projects the same way.
 *
 * A checker writes id numbers and the `isReferenced` mark on a shared file.
 * It also gives a library function an empty `exports` table when a CommonJS
 * file of the SDK exports that function. None of these changes a result of a
 * later program. A checker keeps its results in tables of its own, and it
 * copies a library symbol before it merges a declaration into that symbol.
 *
 * Only the checks for an unused name read the `isReferenced` mark, and the
 * extractor does not run them. A library symbol keeps its id while the store
 * has its file. The compiler puts that id in the name of a member that a
 * symbol keys, such as `__@iterator@11`. The id comes from a counter of the
 * process. Thus that name changes with the programs that the process made
 * before, with shared files and without them. The extractor does not record
 * that name. It records the key in brackets, such as `[Symbol.iterator]` (see
 * `memberNames` in `node.ts`). It keeps the name of the compiler only for two
 * members of one type that have the same name in brackets.
 *
 * The host shares only a `lib.*` file in the library directory of the
 * compiler. It never shares a file of the SDK: that file can change between
 * two programs.
 *
 * Use `createProgramWithSharedLibraries` to make a program. The host alone
 * does not clear the binder. A program from this host alone is not correct
 * after a failure of the binder, as with the default host.
 */
export function compilerHostWithSharedLibraries(
  options: ts.CompilerOptions,
  compilerVersion: string = ts.versionMajorMinor,
): ts.CompilerHost {
  const host = ts.createCompilerHost(options);
  const libraryDirectory = host.getDefaultLibLocation?.();
  if (libraryDirectory === undefined || compilerVersion !== SHARED_LIBRARIES_TYPESCRIPT_VERSION) return host;

  const optionsKey = LIBRARY_KEY_OPTIONS.map((name) => `${name}=${JSON.stringify(options[name])}`).join(';');
  const readSourceFile = host.getSourceFile;
  host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
    if (shouldCreateNewSourceFile || !fileName.startsWith(`${libraryDirectory}/lib.`)) {
      return readSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
    }
    const parse =
      typeof languageVersionOrOptions === 'object'
        ? languageVersionOrOptions
        : { languageVersion: languageVersionOrOptions };
    const key = [optionsKey, parse.languageVersion, parse.impliedNodeFormat, parse.jsDocParsingMode].join('|');
    const files = libraryFilesFor(key);
    const stored = files.get(fileName);
    if (stored?.classifiableNames !== undefined && (stored.parent as ts.Node | undefined) === undefined) return stored;

    // The store keeps only a file from a complete read. When a read throws,
    // the default host parses an empty text. A text that stops in a
    // declaration has a parse error; a library file has none.
    let readFailed = false;
    const reportReadError = (message: string): void => {
      readFailed = true;
      onError?.(message);
    };
    const file: LibraryFile | undefined = readSourceFile(fileName, languageVersionOrOptions, reportReadError);
    if (file !== undefined && !readFailed && !file.parseDiagnostics?.length) files.set(fileName, file);
    return file;
  };
  return host;
}

/**
 * An empty file for `clearBinder`, and a host that gives this file to each
 * program. The name of the file starts at the root. The compiler puts the
 * working directory before a relative name. For a path with a `node_modules`
 * part, it then looks for a `package.json` on disk for each program.
 */
const emptyFile = ts.createSourceFile('/empty.d.ts', '', ts.ScriptTarget.ESNext);
const emptyFileHost: ts.CompilerHost = { ...ts.createCompilerHost({}), getSourceFile: () => emptyFile };

/**
 * Clears the state that the binder of the compiler keeps when it throws, for
 * example on a source file with very deep syntax. With that state, the next
 * file that the binder binds gets wrong symbols, and the types of its program
 * are wrong. After a failure in the JSDoc type aliases of a JS file, the
 * binder throws again for each new file.
 *
 * The binder clears its state at the end of each file. For a file that it
 * bound before, it does only that. Thus this function gives one empty file to
 * the binder again and again. The checker of a program calls the binder: the
 * program here has only the empty file, and it reads no file from disk.
 */
function clearBinder(): void {
  const bindEmptyFile = (): void => {
    ts.createProgram([emptyFile.fileName], { noLib: true, types: [] }, emptyFileHost).getTypeChecker();
  };
  try {
    bindEmptyFile();
  } catch {
    // The binder threw after its walk of the empty file. The file is now a bound file.
    bindEmptyFile();
  }
}

/**
 * `ts.createProgram(rootNames, options)` with the library files of an earlier
 * program, and with its checker.
 *
 * The checker binds each file of the program, directly after `clearBinder`.
 * No other program can come between the two calls. Thus a program is correct
 * also after a program that failed in the binder. Each file that the binder
 * comes to the end of is then a correct file for the store.
 *
 * When the binder throws for this program, the function clears the binder
 * before the error goes to the caller. An earlier program can be in use at
 * that time, and its user can give a new file to the binder later, as
 * `ts.transpileModule` does.
 *
 * The function does not clear the binder after a failure of a different user
 * of the compiler until its next call. The extractor has no `await` between
 * this call and its last use of the compiler. Thus no such failure can come
 * between the two.
 */
export function createProgramWithSharedLibraries(
  rootNames: readonly string[],
  options: ts.CompilerOptions,
): ts.Program {
  const program = ts.createProgram(rootNames, options, compilerHostWithSharedLibraries(options));
  clearBinder();
  try {
    program.getTypeChecker();
  } catch (error) {
    clearBinder();
    throw error;
  }
  return program;
}
