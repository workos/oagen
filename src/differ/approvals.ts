import type {
  BreakingPartApproval,
  Change,
  ChangeApproval,
  DiffApprovals,
  DiffReport,
  DiffReportWithApprovals,
  InvalidDiffApproval,
  ReviewedChange,
  UnmatchedDiffApproval,
} from './types.js';
import {
  CHANGE_SCHEMA,
  breakingPartsOf,
  identityOf,
  itemSchema,
  stepId,
  type IdentityValue,
  type ListSchema,
  type NodeSchema,
  type PartIdentity,
  type PartStep,
} from './breaking-parts.js';

/**
 * SDK approvals from `diff.sdkAllow` or the `allow` option of `diffSpecs` (#754).
 *
 * An entry is read through the schema the differ records its breaking
 * parts with (`CHANGE_SCHEMA`), so an entry can name only a change and a
 * part that the differ can report. The rules:
 *
 * - An entry names the changes that carry its `kind` and the keys of that
 *   kind, compared as written: one change, but for the few that can share
 *   their keys, which it names with their `count`. It can name parts of
 *   the change; without them it covers every part.
 * - A part is a flag, or the entries of a list that carry a kind and keys:
 *   one entry, or a `count` of them.
 * - A change is approved only when an active entry covers each part of it
 *   that breaks.
 * - An active entry, and each part it names, must cover a breaking part of
 *   this report.
 * - An entry with `approved: false` is a record: its shape is checked and
 *   nothing else reads it.
 * - An entry that is not valid approves nothing.
 *
 * The result does not depend on the order of the entries; only the
 * positions it reports do.
 */

/** The keys of an entry that do not name the change or a part of it. */
const RECORD_KEYS = ['reason', 'issue', 'approved', 'oldVersion', 'newVersion'] as const;

/** The kinds an entry can name: each kind that the differ can classify as breaking. */
const APPROVABLE_KINDS = (Object.keys(CHANGE_SCHEMA) as Change['kind'][]).filter((kind) => CHANGE_SCHEMA[kind].breaks);

/** One step of a part an entry names: a flag, or the `count` entries of a list that carry `item`. */
type NamedStep =
  | { readonly flag: string }
  | { readonly list: string; readonly item: PartIdentity; readonly count: number };

/** A part an entry names: the path to it. */
type NamedPart = readonly NamedStep[];

/** A valid entry, ready for the match. */
interface CompiledEntry {
  index: number;
  active: boolean;
  /** `kind` and the keys that name the change. */
  identity: PartIdentity;
  /** The text of `identity`: the key the changes are grouped by. */
  key: string;
  /** How many changes of the report the entry names. */
  count: number;
  oldVersion?: string | number;
  newVersion?: string | number;
  /** Each part the entry names. Empty for an entry that names none, and thus covers each. */
  parts: NamedPart[];
  reason: string;
  issue?: string;
}

/**
 * The own properties of an object, each read one time: nothing is read
 * from a prototype, and a getter runs once, so a check and a later use see
 * one value.
 */
type Own = ReadonlyMap<string | symbol, unknown>;

function ownProperties(raw: object): Own {
  const properties = new Map<string | symbol, unknown>();
  for (const key of Reflect.ownKeys(raw)) properties.set(key, (raw as Record<string | symbol, unknown>)[key]);
  return properties;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The positions of a list that hold an entry, in order, with the number of
 * positions that hold none and each key that is not a position. A list
 * with holes (`new Array(1000000)`) is thus read in the time its entries
 * take, not its length.
 */
function ownEntries(list: readonly unknown[]): { indexes: number[]; holes: number; others: string[] } {
  const indexes: number[] = [];
  const others: string[] = [];
  const length = list.length;
  for (const key of Object.keys(list)) {
    const index = Number(key);
    if (Number.isInteger(index) && index >= 0 && index < length && String(index) === key) indexes.push(index);
    else others.push(key);
  }
  return { indexes, holes: Math.max(0, length - indexes.length), others };
}

/** What is wrong with the shape of a list, apart from its entries: a hole, or a key that is no position. */
function listShapeErrors(where: string, holes: number, others: readonly string[], errors: string[]): void {
  if (holes > 0) errors.push(`${where} has ${holes} empty ${holes === 1 ? 'position' : 'positions'}.`);
  for (const key of others) errors.push(`${where}: unknown key ${JSON.stringify(key)}.`);
}

/** A value in words, for a message. Never calls code of the value. */
function inWords(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
    case 'boolean':
    case 'undefined':
      return String(value);
    case 'bigint':
      return 'a bigint';
    case 'symbol':
      return 'a symbol';
    case 'function':
      return 'a function';
    default:
      return 'an object';
  }
}

/** What a thrown value says, in a few words. Never throws itself. */
function thrownText(error: unknown): string {
  try {
    if (error instanceof Error && typeof error.message === 'string' && error.message !== '') return error.message;
  } catch {
    // A value whose `message` throws says nothing.
  }
  return 'the value throws when it is read';
}

function quoted(names: readonly string[]): string {
  return names.map((name) => `\`${name}\``).join(', ');
}

function keyInWords(key: string | symbol): string {
  return typeof key === 'string' ? JSON.stringify(key) : 'of type symbol';
}

/** The identity of a node as one line: `operation-modified serviceName="Pets" operationName="createPet"`. */
function identityText(identity: Readonly<Record<string, unknown>>): string {
  const words: string[] = [];
  for (const [key, value] of Object.entries(identity)) {
    words.push(key === 'kind' ? String(value) : `${key}=${JSON.stringify(value)}`);
  }
  return words.join(' ');
}

/** A name as an entry can give it: a string, or the number or boolean the report prints in its place. */
function isName(value: unknown): value is string | number | boolean {
  return (
    typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
  );
}

/**
 * `count` of an entry or of a nested entry: how many changes, or entries
 * of the list, it names. 1 when the key is absent.
 */
function readCount(own: Own, where: string, errors: string[]): number {
  const value = own.get('count');
  if (value === undefined) return 1;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  errors.push(`${where}: \`count\` must be a whole number of 1 or more, not ${inWords(value)}.`);
  return 1;
}

/**
 * Reads the keys that name a node from its own properties, and the parts
 * it names below it. `extra` are the other keys the node can carry. Each
 * problem is added to `errors` with the place it is at; the result is only
 * used when there is none.
 */
function readNode(
  schema: NodeSchema,
  own: Own,
  where: string,
  extra: readonly string[],
  errors: string[],
): { keys: Record<string, IdentityValue>; parts: NamedPart[] } {
  const keys: Record<string, IdentityValue> = {};
  for (const { key, type, required } of schema.keys) {
    if (!own.has(key)) {
      if (required) errors.push(`${where}: \`${key}\` is required.`);
      continue;
    }
    const value = own.get(key);
    // A key set to `undefined` is reported with the other keys, below.
    if (value === undefined) continue;
    if (type === 'name') {
      if (isName(value)) keys[key] = value;
      else
        errors.push(
          `${where}: \`${key}\` must be a string, or the number or boolean that the report prints, not ${inWords(value)}.`,
        );
    } else if (type === 'number') {
      if (typeof value === 'number' && Number.isFinite(value)) keys[key] = value;
      else errors.push(`${where}: \`${key}\` must be a number, not ${inWords(value)}.`);
    } else {
      const parents = readParents(value, `${where}.${key}`, errors);
      if (parents) keys[key] = parents;
    }
  }
  if (schema.oneOf) {
    // Exactly one group is given in full, and no key of another group.
    const given = schema.oneOf.map((group) => group.filter((key) => own.get(key) !== undefined).length);
    const full = given.filter((count, i) => count === schema.oneOf![i].length).length;
    const partial = given.filter((count, i) => count > 0 && count < schema.oneOf![i].length).length;
    if (full !== 1 || partial > 0) {
      const groups = schema.oneOf.map((group) => group.map((key) => `\`${key}\``).join(' and ')).join(', or ');
      errors.push(`${where}: name the owner with exactly one of ${groups}.`);
    }
  }

  const parts: NamedPart[] = [];
  for (const flag of schema.flags) {
    const value = own.get(flag);
    if (value === undefined) continue;
    if (value === true) parts.push([{ flag }]);
    else errors.push(`${where}: \`${flag}\` must be \`true\` to name the part, not ${inWords(value)}.`);
  }
  for (const [list, listSchema] of Object.entries(schema.lists)) {
    const value = own.get(list);
    if (value === undefined) continue;
    for (const part of readList(listSchema, value, `${where}.${list}`, list, errors)) parts.push(part);
  }

  const known = new Set<string>([...schema.keys.map(({ key }) => key), ...schema.flags, ...extra]);
  for (const list of Object.keys(schema.lists)) known.add(list);
  for (const [key, value] of own) {
    if (typeof key === 'string' && known.has(key)) {
      // A key that is present says something. One set to `undefined` (a
      // value computed from nothing) must not read as a key left out: the
      // entry would name fewer parts, or no version, and so cover more.
      if (value === undefined && key !== 'kind') {
        errors.push(`${where}: \`${key}\` is \`undefined\`. Give it a value, or leave the key out.`);
      }
      continue;
    }
    const names = [...schema.flags, ...Object.keys(schema.lists)];
    const hint = names.length > 0 ? ` The parts an entry can name here are ${quoted(names)}.` : '';
    errors.push(`${where}: unknown key ${keyInWords(key)}.${hint}`);
  }
  return { keys, parts };
}

/** `parents` of a nested callback: a list of callbacks, each named by its triple. */
function readParents(value: unknown, where: string, errors: string[]): Array<Record<string, string>> | undefined {
  // The length of a list is read one time, in `ownEntries`.
  const entries = Array.isArray(value) ? ownEntries(value) : undefined;
  if (!Array.isArray(value) || !entries || entries.indexes.length + entries.holes === 0) {
    errors.push(`${where} must be a list of callbacks that is not empty, not ${inWords(value)}.`);
    return undefined;
  }
  const { indexes, holes, others } = entries;
  listShapeErrors(where, holes, others, errors);
  const parents: Array<Record<string, string>> = [];
  const triple = ['name', 'expression', 'httpMethod'];
  for (const i of indexes) {
    const parent: unknown = value[i];
    if (!isRecord(parent)) {
      errors.push(`${where}[${i}] must be an object, not ${inWords(parent)}.`);
      continue;
    }
    const own = ownProperties(parent);
    const read: Record<string, string> = {};
    for (const key of triple) {
      const part = own.get(key);
      if (typeof part === 'string') read[key] = part;
      else errors.push(`${where}[${i}]: \`${key}\` must be a string, not ${inWords(part)}.`);
    }
    for (const key of own.keys()) {
      if (typeof key === 'string' && triple.includes(key)) continue;
      errors.push(`${where}[${i}]: unknown key ${keyInWords(key)}.`);
    }
    parents.push(read);
  }
  return parents;
}

/** The parts the entries of one list of an entry name: each entry itself, or the parts it names below it. */
function readList(schema: ListSchema, value: unknown, where: string, list: string, errors: string[]): NamedPart[] {
  // The length of a list is read one time, in `ownEntries`.
  const entries = Array.isArray(value) ? ownEntries(value) : undefined;
  if (!Array.isArray(value) || !entries || entries.indexes.length + entries.holes === 0) {
    errors.push(`${where} must be a list that is not empty, not ${inWords(value)}: name each entry it covers.`);
    return [];
  }
  const { indexes, holes, others } = entries;
  listShapeErrors(where, holes, others, errors);
  const parts: NamedPart[] = [];
  // Each part the list names, by the text of its path, with the position of
  // the nested entry that named it first.
  const seen = new Map<string, number>();
  for (const i of indexes) {
    const raw: unknown = value[i];
    const at = `${where}[${i}]`;
    if (!isRecord(raw)) {
      errors.push(`${at} must be an object, not ${inWords(raw)}.`);
      continue;
    }
    const own = ownProperties(raw);
    let kind: string | undefined;
    if (schema.kinds) {
      const given = own.get('kind');
      if (typeof given !== 'string' || !Object.hasOwn(schema.kinds, given)) {
        errors.push(`${at}: \`kind\` must be one of ${quoted(Object.keys(schema.kinds))}, not ${inWords(given)}.`);
        continue;
      }
      kind = given;
    }
    const item = itemSchema(schema, kind)!;
    if (!item.breaks) {
      errors.push(`${at}: a \`${kind}\` entry is never breaking, so there is nothing to approve.`);
      continue;
    }
    const before = errors.length;
    const count = readCount(own, at, errors);
    const { keys, parts: below } = readNode(item, own, at, schema.kinds ? ['kind', 'count'] : ['count'], errors);
    if (errors.length > before) continue;
    const step: NamedStep = { list, item: identityOf(item, keys, kind), count };
    const named: NamedPart[] = below.length === 0 ? [[step]] : below.map((part) => [step, ...part]);
    // An entry names each part one time. The check is on each part by
    // itself, so it does not depend on the order of the nested entries or
    // of the parts below them: `[a, b]` beside `[b, a]`, and `[a, b]`
    // beside `[b, c]`, name a part two times. The same nested entry two
    // times says nothing more; two entries of the report that carry one
    // kind and one set of keys are named with `count`, which is not in the
    // path, so one name with two counts is refused here too.
    const repeated = named.find((part) => seen.has(pathText(part)));
    if (repeated) {
      const first = seen.get(pathText(repeated))!;
      if (below.length === 0) {
        errors.push(`${at} is given two times. To name two entries of the report, give \`count: 2\` one time.`);
      } else {
        const sizes = repeated.map((part) => ('flag' in part ? 1 : part.count));
        errors.push(
          `${at} names a part that ${where}[${first}] names too: ${JSON.stringify(fragment(repeated, sizes))}.`,
        );
      }
      continue;
    }
    for (const part of named) {
      seen.set(pathText(part), i);
      parts.push(part);
    }
  }
  return parts;
}

/**
 * The text of the path of a named part, without its counts: the name of
 * the part. Each step is JSON, and the steps are one JSON list, so two
 * paths have one text exactly when they have the same steps.
 */
function pathText(part: NamedPart): string {
  return JSON.stringify(part.map((step) => ('flag' in step ? [step.flag] : [step.list, step.item])));
}

/** The text of a named part, with its counts: two parts are the same exactly when their texts are equal. */
function partText(part: NamedPart): string {
  return JSON.stringify(part.map((step) => ('flag' in step ? [step.flag] : [step.list, step.item, step.count])));
}

/** One SDK approval, checked: the compiled entry, or what is wrong with it. */
function compileEntry(raw: unknown, index: number, path: string): CompiledEntry | string[] {
  const where = `${path}[${index}]`;
  if (!isRecord(raw)) return [`${where} must be an object, not ${inWords(raw)}.`];
  const own = ownProperties(raw);
  const errors: string[] = [];

  const kind = own.get('kind');
  let schema: NodeSchema | undefined;
  if (typeof kind !== 'string' || !Object.hasOwn(CHANGE_SCHEMA, kind)) {
    errors.push(`${where}: \`kind\` must be one of ${quoted(APPROVABLE_KINDS)}, not ${inWords(kind)}.`);
  } else if (!CHANGE_SCHEMA[kind as Change['kind']].breaks) {
    errors.push(`${where}: a \`${kind}\` change is never breaking, so there is nothing to approve.`);
  } else {
    schema = CHANGE_SCHEMA[kind as Change['kind']];
  }

  const reason = own.get('reason');
  if (!own.has('reason')) errors.push(`${where}: \`reason\` is required.`);
  else if (reason !== undefined && typeof reason !== 'string') {
    errors.push(`${where}: \`reason\` must be a string, not ${inWords(reason)}.`);
  } else if (typeof reason === 'string' && reason.trim() === '') errors.push(`${where}: \`reason\` must not be blank.`);

  const issue = own.get('issue');
  if (issue !== undefined && typeof issue !== 'string') {
    errors.push(`${where}: \`issue\` must be a string, not ${inWords(issue)}.`);
  } else if (typeof issue === 'string' && issue.trim() === '') errors.push(`${where}: \`issue\` must not be blank.`);

  // A version is compared with what the report prints: a string, or a
  // number when the document writes `info.version` as a YAML number.
  const version = (key: 'oldVersion' | 'newVersion'): string | number | undefined => {
    const value = own.get(key);
    if (value === undefined || typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    errors.push(`${where}: \`${key}\` must be a string, or the number that the report prints, not ${inWords(value)}.`);
    return undefined;
  };
  const oldVersion = version('oldVersion');
  const newVersion = version('newVersion');

  const approved = own.get('approved');
  if (approved !== undefined && typeof approved !== 'boolean') {
    errors.push(`${where}: \`approved\` must be \`true\` or \`false\`, not ${inWords(approved)}.`);
  }
  const count = readCount(own, where, errors);

  // Without a known kind there is no schema to read the other keys with.
  if (!schema) return errors;
  const { keys, parts } = readNode(schema, own, where, ['kind', 'count', ...RECORD_KEYS], errors);
  if (errors.length > 0) return errors;

  const identity = identityOf(schema, keys, kind as string);
  return {
    index,
    active: approved !== false,
    identity,
    key: JSON.stringify(identity),
    count,
    ...(oldVersion !== undefined ? { oldVersion } : {}),
    ...(newVersion !== undefined ? { newVersion } : {}),
    parts,
    reason: reason as string,
    ...(typeof issue === 'string' ? { issue } : {}),
  };
}

/** Check the section in both modes without evaluating the inactive list. */
export function readApprovalList(config: unknown, listKey: 'allow' | 'sdkAllow', fromFile: boolean) {
  const errors: string[] = [];
  if (!isRecord(config)) {
    errors.push(`\`diff\` must be an object, not ${inWords(config)}.`);
    return { rules: undefined, errors };
  }
  const otherKey = fromFile ? 'sdkAllow' : 'wireAllow';
  for (const key of Reflect.ownKeys(config)) {
    if (key !== 'allow' && key !== otherKey) errors.push(`diff: unknown key ${keyInWords(key)}.`);
  }
  return { rules: Object.hasOwn(config, listKey) ? config[listKey] : undefined, errors };
}

/**
 * The entries of a `diff` section, checked. `undefined` when the section
 * gives no list: there are no approvals, and the report stays as it is. A
 * section or a list of the wrong type is one problem without a position.
 * Reading never throws: a value that fails when it is read (a getter, a
 * proxy) is a problem of its entry.
 */
function compileConfig(
  config: unknown,
  listKey: 'allow' | 'sdkAllow',
): { entries: CompiledEntry[]; invalid: InvalidDiffApproval[] } | undefined {
  const entries: CompiledEntry[] = [];
  const invalid: InvalidDiffApproval[] = [];
  try {
    const path = `diff.${listKey}`;
    const { rules: allow, errors } = readApprovalList(config, listKey, listKey === 'sdkAllow');
    // A section without a list, or with `allow: undefined`, approves
    // nothing and asks for nothing: the report is the plain one.
    if (allow === undefined && errors.length === 0) return undefined;
    if (allow !== undefined && !Array.isArray(allow)) {
      errors.push(`\`${path}\` must be a list of approvals, not ${inWords(allow)}.`);
    }
    if (!Array.isArray(allow)) return { entries, invalid: [{ errors }] };
    const { indexes, holes, others } = ownEntries(allow);
    listShapeErrors(path, holes, others, errors);
    if (errors.length > 0) invalid.push({ errors });

    // The text of each active entry seen, to refuse the same entry given two times.
    const seen = new Map<string, number>();
    for (const index of indexes) {
      let compiled: CompiledEntry | string[];
      try {
        compiled = compileEntry(allow[index], index, path);
      } catch (error) {
        compiled = [`${path}[${index}] cannot be read: ${thrownText(error)}`];
      }
      if (Array.isArray(compiled)) {
        invalid.push({ index, errors: compiled });
        continue;
      }
      if (compiled.active) {
        const text = JSON.stringify([
          compiled.key,
          compiled.count,
          compiled.oldVersion ?? null,
          compiled.newVersion ?? null,
          compiled.parts.map(partText).sort(),
        ]);
        const first = seen.get(text);
        if (first !== undefined) {
          invalid.push({ index, errors: [`${path}[${index}] is the same entry as ${path}[${first}].`] });
          continue;
        }
        seen.set(text, index);
      }
      entries.push(compiled);
    }
    return { entries, invalid };
  } catch (error) {
    return { entries: [], invalid: [{ errors: [`\`diff\` cannot be read: ${thrownText(error)}`] }] };
  }
}

/**
 * The nodes of the report that one name stands for, and what breaks below
 * them. At the top, the breaking changes that carry one kind and one set
 * of keys; below, the entries of a list that carry one kind and one set of
 * keys, under the nodes above. Almost always one node. `members` holds
 * each node, so its size is the `count` an entry has to give to name the
 * group, and the group below a flag or a list entry is found by the text
 * of its step.
 */
interface Group {
  /** The step from the group above; absent at the top. */
  step?: PartStep;
  /** Each node of the report in the group, by the positions that lead to it. */
  members: Set<string>;
  /** The groups below, by the text of their step, in the order the differ recorded them. */
  children: Map<string, Group>;
  /** The active entries that name the group itself, and thus cover each part below it, in the order of the list. */
  by: CompiledEntry[];
}

/** The changes of the report that carry one kind and one set of keys. */
interface Root {
  identity: PartIdentity;
  group: Group;
  /** How many of them are additive: an entry for them has nothing to approve. */
  additive: number;
  /** The approval each of the breaking ones prints, made one time. */
  approval?: ChangeApproval;
}

const newGroup = (step?: PartStep): Group => ({ step, members: new Set(), children: new Map(), by: [] });

/** `count: n` for a group of more than one node: what an entry adds to its keys to name them all. */
function countOf(size: number): { count?: number } {
  return size > 1 ? { count: size } : {};
}

/**
 * A part as an entry spells it, from the steps that lead to it: `{}` for
 * the change as a whole, `{ flag: true }` for a flag, and `{ list: [{
 * …keys, …rest }] }` for a list entry with what follows below it. `sizes`
 * gives the `count` of each step. A copy of the keys of this object into
 * an entry, beside its `kind` and keys, narrows the entry to the part.
 */
function fragment(steps: ReadonlyArray<PartStep | NamedStep>, sizes: readonly number[]): Record<string, unknown> {
  let rest: Record<string, unknown> = {};
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    rest = 'flag' in step ? { [step.flag]: true } : { [step.list]: [{ ...step.item, ...countOf(sizes[i]), ...rest }] };
  }
  return rest;
}

/**
 * What to write in the place of a `model-removed` or `enum-removed` entry
 * that matches nothing, when the report has a rename of that name (#868):
 * the differ reported such a rename as a removal before, and the entry
 * was written for that report. The text is empty in each other case. The
 * entry still approves nothing.
 */
function renameInstead(identity: PartIdentity, changes: readonly Change[]): string {
  const kind =
    identity.kind === 'model-removed' ? 'model-renamed' : identity.kind === 'enum-removed' ? 'enum-renamed' : undefined;
  if (!kind) return '';
  const rename = changes.find((change) => change.kind === kind && change.oldName === identity.name);
  if (rename?.kind !== kind) return '';
  const { oldName, newName } = rename;
  return ` The report has a \`${kind}\` change for this name. Write ${JSON.stringify({ kind, oldName, newName })} in the place of this entry.`;
}

/**
 * `report` with the approvals of `config` applied: `report` itself when
 * `config` gives no SDK approval list, so a diff without approvals is the same
 * object as before. See the rules at the top of this file.
 */
export function applyDiffApprovals(
  report: DiffReport,
  config: unknown,
  listKey: 'allow' | 'sdkAllow' = 'allow',
): DiffReport | DiffReportWithApprovals {
  const compiled = compileConfig(config, listKey);
  if (!compiled) return report;
  const { entries, invalid } = compiled;

  // The changes, grouped by the text of their kind and keys, each breaking
  // one with the parts the differ recorded for it. A group has more than
  // one breaking change only for a server template a document declares
  // twice; a group below has more than one entry when two entries of a
  // list carry one kind and one set of keys (two `string` variants).
  const roots = new Map<string, Root>();
  const rootOf: Array<Root | undefined> = report.changes.map((change, i) => {
    const identity = identityOf(CHANGE_SCHEMA[change.kind], change, change.kind);
    const key = JSON.stringify(identity);
    let root = roots.get(key);
    if (!root) {
      root = { identity, group: newGroup(), additive: 0 };
      roots.set(key, root);
    }
    if (change.classification !== 'breaking') {
      root.additive++;
      return undefined;
    }
    root.group.members.add(String(i));
    for (const part of breakingPartsOf(change)) {
      let group = root.group;
      let node = String(i);
      for (const step of part) {
        const id = stepId(step);
        let below = group.children.get(id);
        if (!below) {
          below = newGroup(step);
          group.children.set(id, below);
        }
        // The node this step leads to: the entry at its position, under the
        // node above. Two parts below one entry thus count the entry once.
        node = 'flag' in step ? `${node}/` : `${node}/${step.index}`;
        below.members.add(node);
        group = below;
      }
    }
    return root;
  });

  const unmatched: UnmatchedDiffApproval[] = [];
  const inactive: number[] = [];
  for (const entry of entries) {
    if (!entry.active) {
      inactive.push(entry.index);
      continue;
    }
    const miss = (why: string, part?: NamedPart): void => {
      const sizes = part?.map((step) => ('flag' in step ? 1 : step.count));
      unmatched.push({
        index: entry.index,
        entry: { ...entry.identity, ...countOf(entry.count) },
        ...(part && sizes ? { part: fragment(part, sizes) } : {}),
        why,
      });
    };
    if (entry.oldVersion !== undefined && entry.oldVersion !== report.oldVersion) {
      miss(
        `The entry applies to the old version ${JSON.stringify(entry.oldVersion)}; the old document is ${JSON.stringify(report.oldVersion)}.`,
      );
      continue;
    }
    if (entry.newVersion !== undefined && entry.newVersion !== report.newVersion) {
      miss(
        `The entry applies to the new version ${JSON.stringify(entry.newVersion)}; the new document is ${JSON.stringify(report.newVersion)}.`,
      );
      continue;
    }
    const root = roots.get(entry.key);
    if (!root) {
      miss(`The report has no such change.${renameInstead(entry.identity, report.changes)}`);
      continue;
    }
    const breaking = root.group.members.size;
    if (breaking === 0) {
      miss('The change is not breaking.');
      continue;
    }
    if (breaking !== entry.count) {
      miss(
        `The report has ${breaking} such breaking ${breaking === 1 ? 'change' : 'changes'}; the entry names ${entry.count}.`,
      );
      continue;
    }
    // An entry that names no part names the change itself. One that names
    // parts is walked down, one lookup for each step, so the work is in
    // proportion to what the entry names, not to the size of the change.
    if (entry.parts.length === 0) {
      root.group.by.push(entry);
      continue;
    }
    for (const part of entry.parts) {
      let group = root.group;
      let why: string | undefined;
      for (const step of part) {
        const below = group.children.get(stepId(step));
        if (!below) {
          why = 'The change has no such part that breaks.';
          break;
        }
        // A name stands for a group of a known size. A list entry gives the
        // size as its `count`. A flag has no count: it names the flag of
        // each node of the group above, so it has to break in each of them.
        // Above is one change, but for the few changes that share their kind
        // and keys; there, an entry for the flag of one of them must not
        // also cover the flag of the other when it breaks later.
        const size = below.members.size;
        if ('list' in step && size !== step.count) {
          why = `The change has ${size} such breaking ${size === 1 ? 'entry' : 'entries'}; the entry names ${step.count}.`;
          break;
        }
        if ('flag' in step && size !== group.members.size) {
          why = `The part breaks in ${size} of the ${group.members.size} changes that the entry names; name the changes without this part.`;
          break;
        }
        group = below;
      }
      if (why !== undefined) miss(why, part);
      // The entries are read one at a time, so an entry that names a group
      // two times is last in its list already.
      else if (group.by.at(-1) !== entry) group.by.push(entry);
    }
  }

  /** What each breaking change of `root` prints: each part below it, and the entries that cover the part. */
  const approvalOf = (root: Root): ChangeApproval => {
    const parts: BreakingPartApproval[] = [];
    const steps: PartStep[] = [];
    const sizes: number[] = [];
    const walk = (group: Group, above: readonly CompiledEntry[]): void => {
      // An entry covers a part when it names the part or a group above it.
      const by = group.by.length === 0 ? above : [...above, ...group.by];
      if (group.children.size === 0) {
        const covering = by.length > 1 ? [...new Set(by)].sort((a, b) => a.index - b.index) : by;
        parts.push({
          part: fragment(steps, sizes),
          approved: covering.length > 0,
          approvedBy: covering.map(({ index, reason, issue }) => ({
            index,
            reason,
            ...(issue !== undefined ? { issue } : {}),
          })),
        });
        return;
      }
      for (const below of group.children.values()) {
        steps.push(below.step!);
        sizes.push(below.members.size);
        walk(below, by);
        steps.pop();
        sizes.pop();
      }
    };
    walk(root.group, []);
    return {
      approved: parts.every((part) => part.approved),
      entry: { ...root.identity, ...countOf(root.group.members.size) },
      parts,
    };
  };

  let approvedBreaking = 0;
  let breakingChanges = 0;
  const changes: ReviewedChange[] = report.changes.map((change, i) => {
    const root = rootOf[i];
    if (!root) return change;
    root.approval ??= approvalOf(root);
    breakingChanges++;
    if (root.approval.approved) approvedBreaking++;
    return { ...change, approval: root.approval };
  });

  const approvals: DiffApprovals = { unmatched, invalid, inactive };
  return {
    ...report,
    changes,
    summary: { ...report.summary, approvedBreaking, unapprovedBreaking: breakingChanges - approvedBreaking },
    approvals,
  };
}

/** Without a list, `diffSpecs` omits `approvals` and the CLI prints it as null. */
export function hasDiffApprovals(report: DiffReport | DiffReportWithApprovals): report is DiffReportWithApprovals {
  return 'approvals' in report && report.approvals != null;
}

/**
 * Whether the approvals of `report` fail the run: a breaking change has a
 * part that no active entry covers, an active entry or a part it names
 * covers nothing, or an entry is not valid.
 */
export function diffApprovalsFail(report: DiffReportWithApprovals): boolean {
  return (
    report.summary.unapprovedBreaking > 0 ||
    report.approvals.unmatched.length > 0 ||
    report.approvals.invalid.length > 0
  );
}

/**
 * Why the approvals of `report` fail the run, one line each: each breaking
 * change that is not approved with each part that no entry covers, each
 * entry or named part that approves nothing, and each entry that is not
 * valid. Empty when `diffApprovalsFail` is `false`.
 */
export function explainDiffApprovals(
  report: DiffReportWithApprovals,
  listKey: 'allow' | 'sdkAllow' = 'allow',
): string[] {
  const lines: string[] = [];

  const open = report.changes.filter((change) => change.approval && !change.approval.approved);
  if (open.length > 0) {
    lines.push(`${open.length} breaking ${open.length === 1 ? 'change is' : 'changes are'} not approved:`);
    for (const { approval } of open) {
      lines.push(`  ${identityText(approval!.entry)}`);
      for (const { part, approved } of approval!.parts) {
        if (!approved) lines.push(`    not approved: ${JSON.stringify(part)}`);
      }
    }
  }

  const { unmatched, invalid } = report.approvals;
  if (unmatched.length > 0) {
    lines.push(`diff.${listKey} has entries that approve nothing:`);
    for (const { index, entry, part, why } of unmatched) {
      const named = part ? `, part ${JSON.stringify(part)}` : '';
      lines.push(`  diff.${listKey}[${index}] (${identityText(entry)}${named}): ${why}`);
    }
  }

  if (invalid.length > 0) {
    lines.push('The `diff` section is not valid:');
    for (const { errors } of invalid) {
      for (const error of errors) lines.push(`  ${error}`);
    }
  }
  return lines;
}
