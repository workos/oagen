import type { ApiInterface, ApiParam } from '../types.js';

/** Sort an object's keys alphabetically. Shared across all extractors for deterministic output. */
export function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  const sorted: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) {
    setOwn(sorted, key, record[key]);
  }
  return sorted;
}

/**
 * Stores `value` under `key` as one of the record's own keys.
 *
 * `record[key] = value` does that for every key but `__proto__`. There it goes to the setter
 * every object inherits, which replaces the record's prototype when the value is an object
 * and does nothing otherwise. Either way no key is added, so the entry is missing from
 * `Object.keys` and from the JSON written for the surface.
 */
function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * The overloads collected so far for the method called `name`, starting the list on first use.
 *
 * `methods[name]` cannot answer "has this name been seen": it also finds what every object
 * inherits, so a method called `toString`, `valueOf` or `constructor` would read as a list
 * that is already there. Only the record's own keys count.
 */
export function overloadsOf<T>(methods: Record<string, T[]>, name: string): T[] {
  if (!Object.hasOwn(methods, name)) setOwn(methods, name, []);
  return methods[name];
}

/** Collects per-file export names, deduplicating and sorting on finalization. */
export class ExportCollector {
  private map = new Map<string, Set<string>>();

  add(sourceFile: string, name: string): void {
    let set = this.map.get(sourceFile);
    if (!set) {
      set = new Set();
      this.map.set(sourceFile, set);
    }
    set.add(name);
  }

  toRecord(): Record<string, string[]> {
    const result: Record<string, string[]> = {};
    for (const [file, names] of this.map) {
      result[file] = [...names].sort();
    }
    return result;
  }
}

/**
 * Collects the constructor of each type that an extractor writes as an
 * interface, and writes `constructorParams` for the names that have one
 * answer.
 *
 * A surface has one record for a name. An SDK can declare two types with one
 * name (a nested class in two files, a class in two namespaces), and the
 * record then holds one of them. A reader of `constructorParams` cannot tell
 * which. The key is thus written only when each declaration with the name has
 * a constructor that the extractor read whole, and the constructors are the
 * same list. The fail-closed rule of `ApiInterface.constructorParams` covers
 * the other cases: the key is absent.
 */
export class ConstructorParamsByName {
  private byName = new Map<string, ApiParam[] | null>();

  /** Record one declaration of `name`. `params` is absent when its constructor was not read whole. */
  add(name: string, params: ApiParam[] | undefined): void {
    if (!this.byName.has(name)) {
      this.byName.set(name, params ?? null);
      return;
    }
    const previous = this.byName.get(name);
    if (!previous || !params || JSON.stringify(previous) !== JSON.stringify(params)) this.byName.set(name, null);
  }

  /** Write the key on each interface whose name has one constructor. */
  writeTo(interfaces: Record<string, ApiInterface>): void {
    for (const [name, params] of this.byName) {
      if (params && Object.hasOwn(interfaces, name)) interfaces[name].constructorParams = params;
    }
  }
}

/**
 * Returns the text of a type as one line has it, for a parameter of
 * `ApiInterface.constructorParams`. A type can go over more than one line in
 * the source: `Map<String,\n    String>`. A line break and the indentation
 * around it are no part of the type. They become nothing after an opening
 * bracket and before a closing bracket or a comma, and one space in each
 * other place.
 *
 * A text with a comment in it stays as it is: the end of a line is the end
 * of the comment.
 *
 * A quoted string stays as it is. A line break in a string is a part of its
 * value: `Literal["""a\nb"""]` names the value `a\nb`, and `a b` is a
 * different value.
 */
export function typeOnOneLine(type: string): string {
  const text = type.trim();
  if (!text.includes('\n') || /#|\/\/|\/\*/.test(text)) return text;
  let joined = '';
  let end = 0;
  for (const quoted of text.matchAll(QUOTED_STRING)) {
    joined += joinLines(text.slice(end, quoted.index)) + quoted[0];
    end = quoted.index + quoted[0].length;
  }
  return joined + joinLines(text.slice(end));
}

/**
 * A quoted string in the text of a type: a string in three quotes, which can
 * have a line break, or a string in one quote. A backslash keeps the character
 * after it in the string.
 */
const QUOTED_STRING =
  /"""(?:\\[\s\S]|[^\\])*?"""|'''(?:\\[\s\S]|[^\\])*?'''|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'/g;

/** Joins the lines of a text that has no quoted string in it. */
function joinLines(text: string): string {
  return text.replace(/([<([]?)[ \t]*(?:\r?\n[ \t]*)+([>)\],]?)/g, (_lineBreak, open: string, close: string) =>
    open || close ? `${open}${close}` : ' ',
  );
}
