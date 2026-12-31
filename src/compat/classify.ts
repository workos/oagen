/**
 * Change classifier for compatibility verification.
 *
 * Takes raw diffs between baseline and candidate compat snapshots and
 * classifies each change into a specific category with policy-aware severity.
 */

import type { CompatSymbol, CompatParameter, LanguageId } from './ir.js';
import type { CompatPolicyHints } from './policy.js';
import type { CompatChangeCategory, CompatChangeSeverity, CompatProvenance } from './config.js';
import { defaultSeverityForCategory } from './config.js';
import { codeSpan } from '../utils/markdown.js';

/** A single classified compatibility change. */
export interface ClassifiedChange {
  /** Specific change category. */
  category: CompatChangeCategory;
  /** Policy-aware severity (may differ from defaultSeverityForCategory). */
  severity: CompatChangeSeverity;
  /** Fully-qualified symbol path. */
  symbol: string;
  /** Deterministic ID for grouping related changes across languages. */
  conceptualChangeId: string;
  /** Where the drift originated. */
  provenance: CompatProvenance;
  /** Description of the old state. */
  old: Record<string, string>;
  /** Description of the new state. */
  new: Record<string, string>;
  /** Human-readable explanation. */
  message: string;
  /**
   * Optional spec-level remediation hint. Set by post-classification rules
   * (see `detectForkedSchemas` in differ.ts) when a change has a recognized
   * upstream root cause that the spec author can fix. Surfaces in both the
   * machine-readable report and the human-readable summary.
   */
  remediation?: string;
}

/** Result of classifying all changes between two snapshots. */
export interface ClassificationResult {
  changes: ClassifiedChange[];
  summary: {
    breaking: number;
    softRisk: number;
    additive: number;
  };
}

// ---------------------------------------------------------------------------
// Type-form normalization
// ---------------------------------------------------------------------------

/**
 * Normalize a type annotation string to a canonical form before equality
 * comparison. Emitters evolve their annotation style across releases (e.g.
 * Python's PEP 604 `X | None` replacing `Optional[X]`, PEP 585 lowercase
 * generics, or dropping quotes from forward refs); such changes are cosmetic
 * and must not register as breaking type changes. A union is one type
 * whatever the order of its members, so `str | int` and `int | str` compare
 * equal too. Only Python needs this today — other languages encode
 * optionality with a single stable spelling (`*Foo`, `Option<T>`, `T?`,
 * `T.nilable(Foo)`) so they use exact comparison.
 * String-literal *values* inside `Literal[...]` are preserved verbatim so a
 * genuine change to a wire value stays visible. When `language` is absent
 * (older snapshots) no normalization is applied, preserving prior behaviour.
 */
function normalizeType(type: string, language?: LanguageId): string {
  if (!type) return type;
  if (language !== 'python') return type;
  return canonicalizePythonType(type);
}

/**
 * The canonical text of a Python annotation: two annotations are read as one
 * type exactly where their canonical texts are equal. The classifier compares
 * a Python field, parameter and return type by it. `pythonHints.isUnionReorder`
 * asks it too, so the hint and the classifier give one answer for two texts.
 * That is not all of the surface differ: `diffSurfaces` asks the hint for a
 * field and for a type alias, and compares a method's signature and a class's
 * property by their texts. The canonical text is compared only: a report
 * prints the annotations as they are written.
 *
 * It is built in two steps.
 *
 * 1. The spellings (`canonicalSpelling`): `Optional[X]` and `Union[X, None]`
 *    are written `X | None`, `List[X]` is `list[X]`, a quoted name is the name.
 * 2. The order (`orderUnionMembers`): a union is the same type whatever the
 *    order of its members and however often one is written, so the members
 *    of every union of that text are put in one order, each once. `str | int`,
 *    `int | str` and `int | str | int` are one text, and so are
 *    `Optional[Union[str, int]]` and `int | None | str`. The values of a
 *    `Literal[...]` are ordered the same way.
 *
 * The second step reads the text of the first and nothing else. So two
 * annotations with one spelled-out text keep one canonical text, and two that
 * get one differ in how the members of a union, or the values of a `Literal`,
 * are ordered, repeated, or grouped in parentheses.
 */
export function canonicalizePythonType(type: string): string {
  return orderUnionMembers(canonicalSpelling(type));
}

/**
 * Returns the members of the union that a type text is, as the classifier
 * reads the text. A comparison uses them to learn if one type holds each
 * member of a different type: `str | int | None` holds each member of
 * `str | int`, and of `str`.
 *
 * For Python, the members are the members of the canonical text
 * (`canonicalizePythonType`), each one time and in its one order.
 * `Optional[Union[str, int]]` gives `int`, `None` and `str`.
 *
 * - A text that is no union is its one member.
 * - A union in an argument is a part of that member: `list[str | int]` has
 *   one member.
 * - A `Literal` with two or more values is the union of the `Literal`s of
 *   each value (PEP 586). `Literal["a", "b"]` gives `Literal["a"]` and
 *   `Literal["b"]`. This applies only where the text has each value as the
 *   source has it. A `Literal` whose values the canonical text does not put
 *   in order (see `orderUnionMembers`) is one member.
 *
 * No other language has a reader of a union here. Each text is its one
 * member, as it is one text for `normalizeType`. The same applies when
 * `language` is absent.
 */
export function canonicalUnionMembers(type: string, language?: LanguageId): string[] {
  if (language !== 'python') return [type];
  return inOneOrder(unionMembers(canonicalSpelling(type), true, true));
}

/** PEP 585 capitalized builtins that map to their lowercase spellings, so
 *  `List[str]` and `list[str]` compare equal. */
const PEP585_BUILTINS: Record<string, string> = {
  List: 'list',
  Dict: 'dict',
  Tuple: 'tuple',
  Set: 'set',
  FrozenSet: 'frozenset',
  Type: 'type',
};

/** Recursively write a Python annotation in one spelling. Structural forms
 *  are normalized (`Optional[X]`→`X | None`, `Union[...]`→` | ` joins, PEP 585
 *  builtins, quoted forward refs, parenthesized unions), but `Literal[...]`
 *  arguments are preserved verbatim — their quotes and inner whitespace are
 *  part of the wire value, not cosmetic. A union's members stay in the order
 *  they are written in: `orderUnionMembers` orders them. */
function canonicalSpelling(s: string): string {
  const t = s.trim();
  if (t.length === 0) return t;
  // Strip a wrapping pair of parentheses — the emitter sometimes groups
  // multi-line unions as `(A | B)`. Recurse in case of nested wrapping.
  // `(A | B) | (C | D)` starts and ends with a parenthesis too, and they are
  // no pair: it is a union of two groups, which `unionMembers` reads.
  if (isOneGroup(t)) {
    return canonicalSpelling(t.slice(1, -1));
  }
  // PEP 604 union at top level: split on `|` and canonicalize each arm. It is
  // looked for before the subscripts below, which read a text by how it
  // starts and ends: `Literal["a"] | Literal["b"]` starts with `Literal[` and
  // ends with `]`, and is a union of two, not one `Literal`.
  if (t.includes('|')) {
    const arms = splitTrimmed(t, '|');
    if (arms.length > 1) return arms.map(canonicalSpelling).join(' | ');
  }
  // Literal[...] holds *values*, not types. Normalize the quote *character*
  // (single ↔ double) so a cosmetic emitter quote-style flip doesn't register
  // as a change, but preserve each argument's inner content verbatim so a
  // real change to a wire value (e.g. `"a b"` → `"a  b"`) stays visible.
  // Only spacing between arguments is normalized. A space before the bracket
  // (`Literal ["a"]`) is spacing too: without it the text falls to the generic
  // branch below, which reads the values as types and drops their quotes, and
  // `orderUnionMembers` would then put in one order values that are not as
  // they are written.
  const literal = /^Literal\s*\[/.exec(t);
  if (literal && t.endsWith(']')) {
    const inner = t.slice(literal[0].length, -1);
    return `Literal[${splitTopLevel(inner, ',')
      .map((p) => p.trim())
      .filter((p) => p.length > 0)
      .map(canonicalizeLiteralArg)
      .join(', ')}]`;
  }
  if (t.startsWith('Optional[') && t.endsWith(']')) {
    return `${canonicalSpelling(t.slice('Optional['.length, -1))} | None`;
  }
  if (t.startsWith('Union[') && t.endsWith(']')) {
    return splitTopLevel(t.slice('Union['.length, -1), ',')
      .map((p) => p.trim())
      .filter((p) => p.length > 0)
      .map(canonicalSpelling)
      .join(' | ');
  }
  // Other generic (Dict[str, Any], list[Foo]): preserve the outer constructor,
  // lowercase PEP 585 builtins, and canonicalize each type argument.
  const open = t.indexOf('[');
  if (open !== -1 && t.endsWith(']')) {
    const outer = t.slice(0, open).trim();
    const inner = t.slice(open + 1, -1);
    const canonicalOuter = PEP585_BUILTINS[outer] ?? outer;
    return `${canonicalOuter}[${splitTopLevel(inner, ',')
      .map((p) => p.trim())
      .filter((p) => p.length > 0)
      .map(canonicalSpelling)
      .join(', ')}]`;
  }
  // Quoted forward ref: "Foo" / 'Foo' → Foo. The emitter quotes type names
  // defined later in the file; the quotes are cosmetic. String-literal values
  // are preserved by the Literal branch above, so this only strips quotes from
  // bare type-name references.
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    return t.slice(1, -1);
  }
  return PEP585_BUILTINS[t] ?? t;
}

/** The qualifiers under which a name is the `typing` construct of that name:
 *  none, as the text imports it, and the two modules that define it. A module
 *  alias (`t.Union`) is not one: the text does not say what `t` stands for. */
const TYPING_QUALIFIERS = ['', 'typing.', 'typing_extensions.'];

/**
 * Put the members of every union of a spelled-out annotation (the text
 * `canonicalSpelling` writes) in one order, each once.
 *
 * - A `|` union: its members, each ordered in turn. The first step writes
 *   `Optional[...]` and `Union[...]` as one flat `|` union, so a union nested
 *   in either is ordered with the union around it. A group in parentheses is
 *   the union it holds: `(A | B) | C` has the members of `A | B | C`.
 * - `Literal[...]`: its values, each verbatim. By PEP 586 a `Literal` of
 *   several values is the union of the `Literal`s of each.
 * - A `Union[...]` the first step leaves as it is written, because it does
 *   not read it for a spelling: `typing.Union[...]`,
 *   `typing_extensions.Union[...]`, and a `Union[...]` inside an annotation
 *   that is quoted whole. Its arguments are ordered and it stays the
 *   subscript it is: `typing.Union[int, str]` is not made the text of
 *   `int | str`.
 * - Any other subscript (`dict[str, int]`, `tuple[str, int]`, the `[A, B]` of
 *   a `Callable`): its arguments stay where they are, since each has its own
 *   meaning, and a union inside one is ordered (`list[str | int]`).
 *
 * What is no type is not read for one, and stays as it is: the metadata of
 * `Annotated[T, ...]`, of which only `T` is ordered, and the arguments of a
 * call (`Field(...)`).
 *
 * The values of a `Literal` are ordered only where the text still has each
 * value as it is written. The first step reads the values of a bare
 * `Literal[...]` and of no other: it reads the arguments of
 * `typing.Literal[...]` as types, and so drops the quotes that tell the one
 * value `"a, b"` from the two values `"a"` and `"b"`. Put in one order, two
 * such `Literal`s that are different types could get one text, and a real
 * change would go unreported. So a `Literal` under a qualifier keeps the
 * order of its values, and so does the first member of a group in
 * parentheses, which the first step reads with the parenthesis as a part of
 * its name (`(Literal["a, b"] | None) | str`).
 */
function orderUnionMembers(text: string): string {
  return inOneOrder(unionMembers(text, true)).join(' | ');
}

/**
 * The members of the union a spelled-out annotation is, each with its own
 * unions in order. A text that is no union is its one member. `verbatim` is
 * false for a text that may be a `Literal` whose values are not as they are
 * written: the first member of a group in parentheses.
 *
 * With `eachValue`, a `Literal` among the members gives one `Literal` for
 * each of its values (`canonicalUnionMembers`). This applies only where the
 * values are as the source has them. It does not apply to a `Literal` in an
 * argument, which is a part of its member. The canonical text does not use
 * `eachValue`.
 */
function unionMembers(text: string, verbatim: boolean, eachValue = false): string[] {
  const arms = text.includes('|') ? splitTrimmed(text, '|', true) : [];
  if (arms.length > 1) return arms.flatMap((arm, index) => unionMembers(arm, verbatim || index > 0, eachValue));
  if (isOneGroup(text)) return unionMembers(text.slice(1, -1).trim(), false, eachValue);
  const open = text.indexOf('[');
  if (open === -1 || !text.endsWith(']')) return [text];
  const head = text.slice(0, open);
  const name = head.slice(head.lastIndexOf('.') + 1);
  const args = splitTrimmed(text.slice(open + 1, -1), ',', true);
  if (name === 'Literal') {
    if (!verbatim || head !== name) return [text];
    const values = inOneOrder(args);
    // A `Literal` with no value is not a union: it stays one member.
    return eachValue && values.length > 0
      ? values.map((value) => `${head}[${value}]`)
      : [`${head}[${values.join(', ')}]`];
  }
  if (name === 'Annotated') return [`${head}[${[orderUnionMembers(args[0] ?? ''), ...args.slice(1)].join(', ')}]`];
  const ordered = args.map(orderUnionMembers);
  const isUnion = name === 'Union' && TYPING_QUALIFIERS.includes(head.slice(0, head.length - name.length));
  return [`${head}[${(isUnion ? inOneOrder(ordered) : ordered).join(', ')}]`];
}

/** The members of a union, or the values of a `Literal`, in the one order a
 *  canonical text has them in (by UTF-16 code unit, the same on every
 *  machine), each once. */
function inOneOrder(members: string[]): string[] {
  return [...new Set(members)].sort();
}

/** Canonicalize one `Literal[...]` argument so semantically identical string
 *  values compare equal regardless of quote style or escape form. The value
 *  is decoded (backslash escapes processed) then re-encoded in a canonical
 *  double-quoted form, so `Literal['say "hi"']` and `Literal["say \\"hi\\""]`
 *  both canonicalize to `"say \"hi\""`. Bare (unquoted) arguments — e.g. an
 *  enum name or a number — are returned unchanged. */
function canonicalizeLiteralArg(arg: string): string {
  const a = arg.trim();
  if (a.length < 2) return a;
  let quote: '"' | "'" | null = null;
  if (a.startsWith('"') && a.endsWith('"')) quote = '"';
  else if (a.startsWith("'") && a.endsWith("'")) quote = "'";
  if (!quote) return a; // bare arg (type ref / number) — not a string literal
  const value = decodeStringLiteral(a.slice(1, -1));
  return `"${encodeDoubleQuoted(value)}"`;
}

/** Decode the backslash escapes inside a Python string literal's content.
 *  Only the delimiter-relevant escapes (`\\`, `\'`, `\"`) are processed;
 *  other sequences (`\n`, `\t`, `\u…`) are kept verbatim since they're
 *  written identically regardless of quote style and so compare equal already. */
function decodeStringLiteral(content: string): string {
  let out = '';
  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    if (c === '\\' && i + 1 < content.length) {
      const next = content[i + 1];
      if (next === '\\' || next === '"' || next === "'") {
        out += next;
        i++;
        continue;
      }
      out += c + next; // preserve unknown escape verbatim
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

/** Re-encode a decoded value as a canonical double-quoted Python string. */
function encodeDoubleQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Split on a separator that sits at bracket-depth 0 and outside string
 *  literals, so commas/pipes inside `Literal["a,b"]` or `"x|y"` are not split.
 *  An escaped matching quote (`\"` inside a double-quoted string) does not
 *  close the string: only a quote preceded by an even number of backslashes
 *  (zero counts) is a real closing delimiter. With `groups`, a separator
 *  inside parentheses is not split on either: the `|` of `(A | B) | C`, the
 *  comma of `Field(gt=0, lt=9)`. */
function splitTopLevel(s: string, sep: string, groups = false): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inStr: string | null = null;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === inStr) {
        let precedingBackslashes = 0;
        for (let j = i - 1; j >= 0 && s[j] === '\\'; j--) precedingBackslashes++;
        if (precedingBackslashes % 2 === 0) inStr = null;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = c;
      continue;
    }
    if (c === '[' || (groups && c === '(')) depth++;
    else if (c === ']' || (groups && c === ')')) depth--;
    else if (c === sep && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

/** True for a text that is one group in parentheses, `(A | B)`: it starts and
 *  ends with a parenthesis, and the one it starts with closes at the end. In
 *  `(A | B) | (C | D)` it closes before, and the text is two groups. A
 *  parenthesis inside a string literal is none. A text whose parentheses do
 *  not balance is no annotation, and is read as it always was: as one group. */
function isOneGroup(t: string): boolean {
  if (!t.startsWith('(') || !t.endsWith(')')) return false;
  let depth = 0;
  let closesEarly = false;
  let inStr: string | null = null;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === inStr) inStr = null;
    } else if (c === '"' || c === "'") inStr = c;
    else if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth < 0) return true;
      if (depth === 0 && i < t.length - 1) closesEarly = true;
    }
  }
  return !(closesEarly && depth === 0);
}

/** `splitTopLevel`, each part trimmed and the empty ones left out (the part
 *  after a trailing comma, the one before a leading `|`). */
function splitTrimmed(s: string, sep: string, groups = false): string[] {
  return splitTopLevel(s, sep, groups)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

// ---------------------------------------------------------------------------
// Classification engine
// ---------------------------------------------------------------------------

/**
 * Classify changes between a baseline and candidate symbol.
 * Returns one or more classified changes for the diff.
 */
export function classifySymbolChanges(
  baseline: CompatSymbol,
  candidate: CompatSymbol | undefined,
  policy: CompatPolicyHints,
  language?: LanguageId,
): ClassifiedChange[] {
  const changes: ClassifiedChange[] = [];

  // Build spec-level ref for cross-language grouping.
  // Prefer schemaName from either symbol (baseline for removals, candidate for adds).
  const specRef = baseline.schemaName ?? candidate?.schemaName;

  // Symbol removed
  if (!candidate) {
    changes.push(
      makeChange({
        category: 'symbol_removed',
        symbol: baseline.fqName,
        old: { symbol: baseline.fqName },
        new: { symbol: '(removed)' },
        message: `Symbol ${codeSpan(baseline.displayName)} was removed`,
        policy,
        specRef,
      }),
    );
    return changes;
  }

  // Symbol renamed
  if (baseline.fqName !== candidate.fqName && baseline.id === candidate.id) {
    changes.push(
      makeChange({
        category: 'symbol_renamed',
        symbol: baseline.fqName,
        old: { name: baseline.fqName },
        new: { name: candidate.fqName },
        message: `Symbol renamed from ${codeSpan(baseline.displayName)} to ${codeSpan(candidate.displayName)}`,
        policy,
        specRef,
      }),
    );
  }

  // Parameter-level changes (for callables and constructors)
  if (baseline.parameters && candidate.parameters) {
    changes.push(...classifyParameterChanges(baseline, candidate, policy, specRef, language));
  }

  // Return type changes (for callables)
  if (
    baseline.returns &&
    candidate.returns &&
    normalizeType(baseline.returns.name, language) !== normalizeType(candidate.returns.name, language)
  ) {
    changes.push(
      makeChange({
        category: 'return_type_changed',
        symbol: baseline.fqName,
        old: { returnType: baseline.returns.name },
        new: { returnType: candidate.returns.name },
        message: `Return type changed for ${codeSpan(baseline.displayName)} from ${codeSpan(baseline.returns.name)} to ${codeSpan(candidate.returns.name)}`,
        policy,
        specRef,
      }),
    );
  }

  // Static ↔ instance flips (for callables). Compared only when both
  // snapshots record staticness — extractors that don't capture it and
  // snapshots written before the field existed never produce this change.
  if (baseline.isStatic !== undefined && candidate.isStatic !== undefined && baseline.isStatic !== candidate.isStatic) {
    changes.push(
      makeChange({
        category: 'staticness_changed',
        symbol: baseline.fqName,
        old: { static: String(baseline.isStatic) },
        new: { static: String(candidate.isStatic) },
        message:
          `${codeSpan(baseline.displayName)} changed from ${baseline.isStatic ? 'static' : 'instance'} ` +
          `to ${candidate.isStatic ? 'static' : 'instance'} — call sites must migrate`,
        policy,
        specRef,
      }),
    );
  }

  // Field/property type changes
  if (baseline.typeRef && candidate.typeRef) {
    const [oldType, newType] = comparedTypeTexts(baseline, candidate);
    if (normalizeType(oldType, language) !== normalizeType(newType, language)) {
      changes.push(
        makeChange({
          category: 'field_type_changed',
          symbol: baseline.fqName,
          old: { type: oldType },
          new: { type: newType },
          message: `Type changed for ${codeSpan(baseline.displayName)} from ${codeSpan(oldType)} to ${codeSpan(newType)}`,
          policy,
          specRef,
        }),
      );
    }
  }

  // Enum member value changes
  if (
    baseline.kind === 'enum_member' &&
    candidate.kind === 'enum_member' &&
    baseline.value !== undefined &&
    candidate.value !== undefined &&
    baseline.value !== candidate.value
  ) {
    changes.push(
      makeChange({
        category: 'enum_member_value_changed',
        symbol: baseline.fqName,
        old: { value: String(baseline.value) },
        new: { value: String(candidate.value) },
        message: `Enum value changed for ${codeSpan(baseline.displayName)} from ${codeSpan(baseline.value)} to ${codeSpan(candidate.value)}`,
        policy,
      }),
    );
  }

  return changes;
}

/**
 * The two type texts a field or property is compared by.
 *
 * `typeRef.name` is the text an extractor has always written, and for a
 * TypeScript interface it is decided by where the member's `?` stands, not by
 * what the member is: an optional member keeps or loses a `| undefined` with
 * its spelling (see `ApiField.resolvedType`). A snapshot written since
 * carries the checker's reading beside it where the two differ, and a type
 * alias's member is written by that reading alone. So when both snapshots
 * record the field's optionality, which only one written since does, the two
 * are compared by the resolved text: two spellings of one member are no
 * change, and a change one spelling hid is one. A snapshot that records no
 * optionality for the field is compared by `typeRef.name`, as it always was.
 */
function comparedTypeTexts(baseline: CompatSymbol, candidate: CompatSymbol): [string, string] {
  const resolved = baseline.optional !== undefined && candidate.optional !== undefined;
  const text = (symbol: CompatSymbol): string =>
    resolved && typeof symbol.resolvedType === 'string' ? symbol.resolvedType : symbol.typeRef!.name;
  return [text(baseline), text(candidate)];
}

/**
 * Classify parameter-level changes between two symbol versions.
 */
function classifyParameterChanges(
  baseline: CompatSymbol,
  candidate: CompatSymbol,
  policy: CompatPolicyHints,
  specRef?: string,
  language?: LanguageId,
): ClassifiedChange[] {
  const changes: ClassifiedChange[] = [];
  const baseParams = baseline.parameters ?? [];
  const candParams = candidate.parameters ?? [];

  const baseByName = new Map(baseParams.map((p) => [p.publicName, p]));
  const candByName = new Map(candParams.map((p) => [p.publicName, p]));
  const isConstructor = baseline.kind === 'constructor';

  // Check each baseline parameter
  for (const baseParam of baseParams) {
    const candParam = candByName.get(baseParam.publicName);

    if (!candParam) {
      // Parameter removed — check if it was renamed
      const positionalMatch = candParams[baseParam.position];
      if (positionalMatch && !baseByName.has(positionalMatch.publicName)) {
        // Position preserved but name changed → rename
        const isBreakingRename = parameterNameIsPublicApi(baseParam, policy, isConstructor);
        changes.push(
          makeChange({
            category: 'parameter_renamed',
            symbol: baseline.fqName,
            old: { parameter: baseParam.publicName },
            new: { parameter: positionalMatch.publicName },
            message: `Parameter ${codeSpan(baseParam.publicName)} renamed to ${codeSpan(positionalMatch.publicName)} on ${codeSpan(baseline.displayName)}`,
            policy,
            specRef,
            severityOverride: isBreakingRename ? undefined : 'soft-risk',
          }),
        );
      } else {
        // Truly removed
        changes.push(
          makeChange({
            category: 'parameter_removed',
            symbol: baseline.fqName,
            old: { parameter: baseParam.publicName },
            new: { parameter: '(removed)' },
            message: `Parameter ${codeSpan(baseParam.publicName)} removed from ${codeSpan(baseline.displayName)}`,
            policy,
            specRef,
          }),
        );
      }
      continue;
    }

    // Requiredness increased (optional → required)
    if (!baseParam.required && candParam.required) {
      changes.push(
        makeChange({
          category: 'parameter_requiredness_increased',
          symbol: baseline.fqName,
          old: { parameter: baseParam.publicName, required: 'false' },
          new: { parameter: candParam.publicName, required: 'true' },
          message: `Parameter ${codeSpan(baseParam.publicName)} became required on ${codeSpan(baseline.displayName)}`,
          policy,
          specRef,
        }),
      );
    }

    // Type narrowed
    if (normalizeType(baseParam.type.name, language) !== normalizeType(candParam.type.name, language)) {
      changes.push(
        makeChange({
          category: 'parameter_type_narrowed',
          symbol: baseline.fqName,
          old: { parameter: baseParam.publicName, type: baseParam.type.name },
          new: { parameter: candParam.publicName, type: candParam.type.name },
          message: `Parameter type changed for ${codeSpan(baseParam.publicName)} on ${codeSpan(baseline.displayName)}`,
          policy,
          specRef,
        }),
      );
    }

    // Position changed.
    //
    // Constructors are governed by `policy.constructorOrderMatters` — some
    // languages treat ctor positional order as part of the public API even
    // when method args are named.
    //
    // For methods, the parameter's `passing` style decides:
    //   - 'positional'     → callers reference by index; reorder is breaking
    //   - 'named'          → both styles work; reorder is soft-risk (positional callers exist)
    //   - 'keyword'        → callers MUST use names (Ruby kwargs, Python kw-only, Elixir); position invisible
    //   - 'options_object' → callers pass a single object literal (Node); position invisible
    if (baseParam.position !== candParam.position) {
      if (isConstructor) {
        if (policy.constructorOrderMatters) {
          changes.push(
            makeChange({
              category: 'constructor_position_changed_order_sensitive',
              symbol: baseline.fqName,
              old: { parameter: baseParam.publicName, position: String(baseParam.position) },
              new: { parameter: candParam.publicName, position: String(candParam.position) },
              message: `Parameter ${codeSpan(baseParam.publicName)} moved from position ${baseParam.position} to ${candParam.position} on ${codeSpan(baseline.displayName)}`,
              policy,
              specRef,
            }),
          );
        } else {
          changes.push(
            makeChange({
              category: 'constructor_reordered_named_friendly',
              symbol: baseline.fqName,
              old: { parameter: baseParam.publicName, position: String(baseParam.position) },
              new: { parameter: candParam.publicName, position: String(candParam.position) },
              message: `Parameter ${codeSpan(baseParam.publicName)} reordered on ${codeSpan(baseline.displayName)} (named-friendly language)`,
              policy,
              specRef,
            }),
          );
        }
      } else if (baseParam.passing === 'positional') {
        changes.push(
          makeChange({
            category: 'parameter_position_changed_order_sensitive',
            symbol: baseline.fqName,
            old: { parameter: baseParam.publicName, position: String(baseParam.position) },
            new: { parameter: candParam.publicName, position: String(candParam.position) },
            message: `Parameter ${codeSpan(baseParam.publicName)} moved from position ${baseParam.position} to ${candParam.position} on ${codeSpan(baseline.displayName)}`,
            policy,
            specRef,
          }),
        );
      } else if (baseParam.passing === 'named') {
        changes.push(
          makeChange({
            category: 'constructor_reordered_named_friendly',
            symbol: baseline.fqName,
            old: { parameter: baseParam.publicName, position: String(baseParam.position) },
            new: { parameter: candParam.publicName, position: String(candParam.position) },
            message: `Parameter ${codeSpan(baseParam.publicName)} reordered on ${codeSpan(baseline.displayName)} (named-friendly language)`,
            policy,
            specRef,
          }),
        );
      }
      // keyword / options_object: position is invisible to callers — no change emitted.
    }
  }

  // Check for new parameters in candidate
  for (const candParam of candParams) {
    if (!baseByName.has(candParam.publicName)) {
      // Check if this was already captured as a rename
      const isRename = changes.some(
        (c) => c.category === 'parameter_renamed' && c.new.parameter === candParam.publicName,
      );
      if (isRename) continue;

      // Record where the parameter landed: a non-terminal insertion displaces
      // every later positional parameter, and consumers reconcile those
      // order-sensitive position changes against the insertion point.
      const isTerminal = candParam.position === candParams.length - 1;
      const category: CompatChangeCategory = candParam.required
        ? 'parameter_requiredness_increased'
        : isTerminal
          ? 'parameter_added_optional_terminal'
          : 'parameter_added_non_terminal_optional';

      if (candParam.required) {
        changes.push(
          makeChange({
            category,
            symbol: baseline.fqName,
            old: { parameter: '(absent)' },
            new: { parameter: candParam.publicName, required: 'true', position: String(candParam.position) },
            message: `Required parameter ${codeSpan(candParam.publicName)} added to ${codeSpan(baseline.displayName)}`,
            policy,
            specRef,
          }),
        );
      } else {
        changes.push(
          makeChange({
            category,
            symbol: baseline.fqName,
            old: { parameter: '(absent)' },
            new: { parameter: candParam.publicName, position: String(candParam.position) },
            message: `Optional parameter ${codeSpan(candParam.publicName)} added to ${codeSpan(baseline.displayName)}`,
            policy,
            specRef,
          }),
        );
      }
    }
  }

  return changes;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parameterNameIsPublicApi(param: CompatParameter, policy: CompatPolicyHints, isConstructor: boolean): boolean {
  if (param.sensitivity.publicName) return true;
  if (isConstructor) return policy.constructorParameterNamesArePublicApi;
  return policy.methodParameterNamesArePublicApi;
}

/**
 * Build a deterministic conceptual change ID.
 *
 * When `specRef` is provided (e.g. "GenerateLinkBody.admin_emails"), it is
 * used instead of the language-specific symbol name.  This ensures the same
 * spec entity produces the same ID across all languages, enabling cross-
 * language rollup in reports.
 */
function buildConceptualChangeId(
  category: CompatChangeCategory,
  symbol: string,
  match: Record<string, string>,
  specRef?: string,
): string {
  const identity = specRef ?? symbol;
  const parts = ['chg', category, identity.replace(/[^a-zA-Z0-9_.]/g, '_')];
  if (match.parameter) parts.push(match.parameter);
  if (match.member) parts.push(match.member);
  return parts.join('_').toLowerCase();
}

function makeChange(opts: {
  category: CompatChangeCategory;
  symbol: string;
  old: Record<string, string>;
  new: Record<string, string>;
  message: string;
  policy: CompatPolicyHints;
  provenance?: CompatProvenance;
  severityOverride?: CompatChangeSeverity;
  specRef?: string;
}): ClassifiedChange {
  return {
    category: opts.category,
    severity: opts.severityOverride ?? defaultSeverityForCategory(opts.category),
    symbol: opts.symbol,
    conceptualChangeId: buildConceptualChangeId(opts.category, opts.symbol, opts.old, opts.specRef),
    provenance: opts.provenance ?? 'unknown',
    old: opts.old,
    new: opts.new,
    message: opts.message,
  };
}

/**
 * Classify a new symbol as additive.
 */
export function classifyAddedSymbol(symbol: CompatSymbol): ClassifiedChange {
  return {
    category: 'symbol_added',
    severity: 'additive',
    symbol: symbol.fqName,
    conceptualChangeId: buildConceptualChangeId('symbol_added', symbol.fqName, {}, symbol.schemaName),
    provenance: 'unknown',
    old: { symbol: '(absent)' },
    new: { symbol: symbol.fqName },
    message: `Symbol ${codeSpan(symbol.displayName)} was added`,
  };
}

/**
 * Classify a field callers must now supply: one a type they build gained as
 * required (no `baseline`), or one that was optional there and is required
 * now. The counterpart of `parameter_requiredness_increased` for the members
 * of the types a callable takes: an options object's fields are its
 * parameters in all but name.
 *
 * The caller decides that the owning type is one callers build (see
 * `inputTypes`) and that the field is required now; `takenBy` is the
 * callable or constructor whose parameters lead to the type.
 */
export function classifyFieldRequirednessIncrease(
  candidate: CompatSymbol,
  baseline: CompatSymbol | undefined,
  takenBy: string,
): ClassifiedChange {
  const category: CompatChangeCategory = 'field_requiredness_increased';
  const owner = candidate.ownerFqName ?? '';
  const field = candidate.fqName.startsWith(`${owner}.`) ? candidate.fqName.slice(owner.length + 1) : candidate.fqName;
  const old: Record<string, string> = baseline ? { field, required: 'false' } : { field: '(absent)' };
  return {
    category,
    severity: defaultSeverityForCategory(category),
    symbol: candidate.fqName,
    conceptualChangeId: buildConceptualChangeId(
      category,
      candidate.fqName,
      old,
      candidate.schemaName ?? baseline?.schemaName,
    ),
    provenance: 'unknown',
    old,
    new: { field, required: 'true', takenBy },
    message: baseline
      ? `Field ${codeSpan(field)} became required on ${codeSpan(owner)}, which callers of ${codeSpan(takenBy)} pass in`
      : `Required field ${codeSpan(field)} added to ${codeSpan(owner)}, which callers of ${codeSpan(takenBy)} pass in`,
  };
}

/**
 * Classify a field its readers may now find missing: required in the
 * baseline, optional in the candidate, and with one type text on both sides,
 * so that `classifySymbolChanges` reports nothing for it.
 *
 * `name: string` → `name?: string` on a TypeScript interface hands a reader
 * the `string | undefined` that `name: string | undefined` and a class's
 * `name?: string` do, and those two are a `field_type_changed` by their text.
 * This is the same change where the snapshot records it as the field's
 * `optional` and not in the text, under the same category: one edit is
 * reported one way however the SDK spells it. The two texts it carries are
 * the ones the field is compared by, which are one text; `required` says what
 * changed, and the message says it in words.
 *
 * The caller decides that the owning type is one callers read (see
 * `certainOutputTypes`), that a field left out reads as a value that is not
 * there in the SDK's language, and that the classifier has no
 * `field_type_changed` of its own for the field. `handedBy` is the callable
 * or the property whose type leads to the field's owner.
 */
export function classifyFieldMadeOptional(
  baseline: CompatSymbol,
  candidate: CompatSymbol,
  handedBy: string,
): ClassifiedChange {
  const category: CompatChangeCategory = 'field_type_changed';
  const owner = baseline.ownerFqName ?? '';
  const field = baseline.fqName.startsWith(`${owner}.`) ? baseline.fqName.slice(owner.length + 1) : baseline.fqName;
  const [oldType, newType] = baseline.typeRef && candidate.typeRef ? comparedTypeTexts(baseline, candidate) : [];
  const text = (type: string | undefined): Record<string, string> => (typeof type === 'string' ? { type } : {});
  const old: Record<string, string> = { ...text(oldType), required: 'true' };
  return {
    category,
    severity: defaultSeverityForCategory(category),
    symbol: baseline.fqName,
    conceptualChangeId: buildConceptualChangeId(
      category,
      baseline.fqName,
      old,
      baseline.schemaName ?? candidate.schemaName,
    ),
    provenance: 'unknown',
    old,
    new: { ...text(newType), required: 'false', handedBy },
    message:
      `Field ${codeSpan(field)} became optional on ${codeSpan(owner)}, which callers read through ${codeSpan(handedBy)}: ` +
      (typeof newType === 'string'
        ? `its value (${codeSpan(newType)}) may now be missing`
        : 'its value may now be missing'),
  };
}

/** Summarize a list of classified changes by severity. */
export function summarizeChanges(changes: ClassifiedChange[]): ClassificationResult['summary'] {
  let breaking = 0;
  let softRisk = 0;
  let additive = 0;
  for (const c of changes) {
    if (c.severity === 'breaking') breaking++;
    else if (c.severity === 'soft-risk') softRisk++;
    else additive++;
  }
  return { breaking, softRisk, additive };
}
