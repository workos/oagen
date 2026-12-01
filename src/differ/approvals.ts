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
  partFragment,
  prefixIds,
  stepId,
  type BreakingPart,
  type IdentityValue,
  type ListSchema,
  type NodeSchema,
  type PartIdentity,
} from './breaking-parts.js';

/**
 * The approvals of `diff.allow`, applied to a report (#754).
 *
 * An entry is read through the schema the differ records its breaking
 * parts with (`CHANGE_SCHEMA`), so an entry can name only a change and a
 * part that the differ can report. The rules:
 *
 * - An entry names one change: its `kind` and the keys of that kind,
 *   compared as written. It can name parts of the change; without them it
 *   covers every part.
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

/** A valid entry, ready for the match. */
interface CompiledEntry {
  index: number;
  active: boolean;
  /** `kind` and the keys that name the change. */
  identity: PartIdentity;
  /** The text of `identity`: the key the changes are indexed by. */
  key: string;
  oldVersion?: string;
  newVersion?: string;
  /** Each part the entry names, by the text that names its path. An entry that names no part holds the empty path. */
  patterns: Map<string, BreakingPart>;
  reason: string;
  issue?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An own property of `source`, `undefined` when it has none: nothing is read from a prototype. */
function own(source: object, key: string): unknown {
  return Object.hasOwn(source, key) ? (source as Record<string, unknown>)[key] : undefined;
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

/** The identity of a node as one line: `operation-modified serviceName="Pets" operationName="createPet"`. */
function identityText(identity: Readonly<Record<string, unknown>>): string {
  const words: string[] = [];
  for (const [key, value] of Object.entries(identity)) {
    words.push(key === 'kind' ? String(value) : `${key}=${JSON.stringify(value)}`);
  }
  return words.join(' ');
}

/**
 * Reads the keys that name a node from `raw`, and the parts `raw` names
 * below it. `extra` are the other keys `raw` can carry. Each problem is
 * added to `errors` with the place it is at; the result is only used when
 * there is none.
 */
function readNode(
  schema: NodeSchema,
  raw: Record<string, unknown>,
  where: string,
  extra: readonly string[],
  errors: string[],
): { keys: Record<string, IdentityValue>; parts: BreakingPart[] } {
  const keys: Record<string, IdentityValue> = {};
  for (const { key, type, required } of schema.keys) {
    const value = own(raw, key);
    if (value === undefined) {
      if (required) errors.push(`${where}: \`${key}\` is required.`);
      continue;
    }
    if (type === 'string') {
      if (typeof value === 'string') keys[key] = value;
      else errors.push(`${where}: \`${key}\` must be a string, not ${inWords(value)}.`);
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
    const given = schema.oneOf.map((group) => group.filter((key) => own(raw, key) !== undefined).length);
    const full = given.filter((count, i) => count === schema.oneOf![i].length).length;
    const partial = given.filter((count, i) => count > 0 && count < schema.oneOf![i].length).length;
    if (full !== 1 || partial > 0) {
      const groups = schema.oneOf.map((group) => group.map((key) => `\`${key}\``).join(' and ')).join(', or ');
      errors.push(`${where}: name the owner with exactly one of ${groups}.`);
    }
  }

  const parts: BreakingPart[] = [];
  for (const flag of schema.flags) {
    const value = own(raw, flag);
    if (value === undefined) continue;
    if (value === true) parts.push([{ flag }]);
    else errors.push(`${where}: \`${flag}\` must be \`true\` to name the part, not ${inWords(value)}.`);
  }
  for (const [list, listSchema] of Object.entries(schema.lists)) {
    const value = own(raw, list);
    if (value === undefined) continue;
    parts.push(...readList(listSchema, value, `${where}.${list}`, list, errors));
  }

  const known = new Set<string>([...schema.keys.map(({ key }) => key), ...schema.flags, ...extra]);
  for (const list of Object.keys(schema.lists)) known.add(list);
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key === 'string' && known.has(key)) continue;
    const names = [...schema.flags, ...Object.keys(schema.lists)];
    const hint = names.length > 0 ? ` The parts an entry can name here are ${quoted(names)}.` : '';
    errors.push(`${where}: unknown key ${typeof key === 'string' ? JSON.stringify(key) : 'of type symbol'}.${hint}`);
  }
  return { keys, parts };
}

/** `parents` of a nested callback: a list of callbacks, each named by its triple. */
function readParents(value: unknown, where: string, errors: string[]): Array<Record<string, string>> | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(`${where} must be a list of callbacks that is not empty, not ${inWords(value)}.`);
    return undefined;
  }
  const parents: Array<Record<string, string>> = [];
  const triple = ['name', 'expression', 'httpMethod'];
  for (let i = 0; i < value.length; i++) {
    const parent: unknown = value[i];
    if (!isRecord(parent)) {
      errors.push(`${where}[${i}] must be an object, not ${inWords(parent)}.`);
      continue;
    }
    const read: Record<string, string> = {};
    for (const key of triple) {
      const part = own(parent, key);
      if (typeof part === 'string') read[key] = part;
      else errors.push(`${where}[${i}]: \`${key}\` must be a string, not ${inWords(part)}.`);
    }
    for (const key of Reflect.ownKeys(parent)) {
      if (typeof key === 'string' && triple.includes(key)) continue;
      errors.push(`${where}[${i}]: unknown key ${typeof key === 'string' ? JSON.stringify(key) : 'of type symbol'}.`);
    }
    parents.push(read);
  }
  return parents;
}

/** The parts the entries of one list of an entry name: each entry itself, or the parts it names below it. */
function readList(schema: ListSchema, value: unknown, where: string, list: string, errors: string[]): BreakingPart[] {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(`${where} must be a list that is not empty, not ${inWords(value)}: name each entry it covers.`);
    return [];
  }
  const parts: BreakingPart[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const raw: unknown = value[i];
    const at = `${where}[${i}]`;
    if (!isRecord(raw)) {
      errors.push(`${at} must be an object, not ${inWords(raw)}.`);
      continue;
    }
    let kind: string | undefined;
    if (schema.kinds) {
      const given = own(raw, 'kind');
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
    const { keys, parts: below } = readNode(item, raw, at, schema.kinds ? ['kind'] : [], errors);
    if (errors.length > before) continue;
    const step = { list, item: identityOf(item, keys, kind) };
    const id = `${stepId(step)}\n${below.map((part) => prefixIds(part).at(-1)).join('\n')}`;
    if (seen.has(id)) errors.push(`${at} is given two times.`);
    seen.add(id);
    if (below.length === 0) parts.push([step]);
    else for (const part of below) parts.push([step, ...part]);
  }
  return parts;
}

/** One entry of `diff.allow`, checked: the compiled entry, or what is wrong with it. */
function compileEntry(raw: unknown, index: number): CompiledEntry | string[] {
  const where = `diff.allow[${index}]`;
  if (!isRecord(raw)) return [`${where} must be an object, not ${inWords(raw)}.`];
  const errors: string[] = [];

  const kind = own(raw, 'kind');
  let schema: NodeSchema | undefined;
  if (typeof kind !== 'string' || !Object.hasOwn(CHANGE_SCHEMA, kind)) {
    errors.push(`${where}: \`kind\` must be one of ${quoted(APPROVABLE_KINDS)}, not ${inWords(kind)}.`);
  } else if (!CHANGE_SCHEMA[kind as Change['kind']].breaks) {
    errors.push(`${where}: a \`${kind}\` change is never breaking, so there is nothing to approve.`);
  } else {
    schema = CHANGE_SCHEMA[kind as Change['kind']];
  }

  const reason = own(raw, 'reason');
  if (reason === undefined) errors.push(`${where}: \`reason\` is required.`);
  else if (typeof reason !== 'string') errors.push(`${where}: \`reason\` must be a string, not ${inWords(reason)}.`);
  else if (reason.trim() === '') errors.push(`${where}: \`reason\` must not be blank.`);

  const optionalText = (key: 'issue' | 'oldVersion' | 'newVersion', blank: boolean): string | undefined => {
    const value = own(raw, key);
    if (value === undefined) return undefined;
    if (typeof value !== 'string') {
      errors.push(`${where}: \`${key}\` must be a string, not ${inWords(value)}.`);
      return undefined;
    }
    if (!blank && value.trim() === '') {
      errors.push(`${where}: \`${key}\` must not be blank.`);
      return undefined;
    }
    return value;
  };
  const issue = optionalText('issue', false);
  // A version is compared as the document writes it, so any string is one.
  const oldVersion = optionalText('oldVersion', true);
  const newVersion = optionalText('newVersion', true);

  const approved = own(raw, 'approved');
  if (approved !== undefined && typeof approved !== 'boolean') {
    errors.push(`${where}: \`approved\` must be \`true\` or \`false\`, not ${inWords(approved)}.`);
  }

  // Without a known kind there is no schema to read the other keys with.
  if (!schema) return errors;
  const { keys, parts } = readNode(schema, raw, where, ['kind', ...RECORD_KEYS], errors);
  if (errors.length > 0) return errors;

  const identity = identityOf(schema, keys, kind as string);
  const patterns = new Map<string, BreakingPart>();
  if (parts.length === 0) patterns.set('', []);
  for (const part of parts) patterns.set(prefixIds(part).at(-1)!, part);
  return {
    index,
    active: approved !== false,
    identity,
    key: JSON.stringify(identity),
    ...(oldVersion !== undefined ? { oldVersion } : {}),
    ...(newVersion !== undefined ? { newVersion } : {}),
    patterns,
    reason: reason as string,
    ...(issue !== undefined ? { issue } : {}),
  };
}

/**
 * The entries of a `diff` section, checked. `allow` is `undefined` when
 * the section gives no list: there are no approvals, and the report stays
 * as it is. A section or a list of the wrong type is one problem without a
 * position. Reading never throws: a value that fails when it is read (a
 * getter, a proxy) is a problem of its entry.
 */
function compileConfig(config: unknown): { entries: CompiledEntry[]; invalid: InvalidDiffApproval[] } | undefined {
  const entries: CompiledEntry[] = [];
  const invalid: InvalidDiffApproval[] = [];
  try {
    if (!isRecord(config)) {
      return { entries, invalid: [{ errors: [`\`diff\` must be an object, not ${inWords(config)}.`] }] };
    }
    const errors: string[] = [];
    for (const key of Reflect.ownKeys(config)) {
      if (key === 'allow') continue;
      errors.push(`diff: unknown key ${typeof key === 'string' ? JSON.stringify(key) : 'of type symbol'}.`);
    }
    const allow = own(config, 'allow');
    if (allow === undefined && errors.length === 0) return undefined;
    if (allow !== undefined && !Array.isArray(allow)) {
      errors.push(`\`diff.allow\` must be a list of approvals, not ${inWords(allow)}.`);
    }
    if (errors.length > 0) invalid.push({ errors });
    if (!Array.isArray(allow)) return { entries, invalid };

    // The text of each active entry seen, to refuse the same entry given two times.
    const seen = new Map<string, number>();
    for (let index = 0; index < allow.length; index++) {
      let compiled: CompiledEntry | string[];
      try {
        compiled = compileEntry(allow[index], index);
      } catch (error) {
        compiled = [`diff.allow[${index}] cannot be read: ${thrownText(error)}`];
      }
      if (Array.isArray(compiled)) {
        invalid.push({ index, errors: compiled });
        continue;
      }
      if (compiled.active) {
        const text = JSON.stringify([
          compiled.key,
          compiled.oldVersion ?? null,
          compiled.newVersion ?? null,
          [...compiled.patterns.keys()].sort(),
        ]);
        const first = seen.get(text);
        if (first !== undefined) {
          invalid.push({ index, errors: [`diff.allow[${index}] is the same entry as diff.allow[${first}].`] });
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

/** One distinct part of a breaking change, and the entries that cover it, in the order of the list. */
interface ReviewedPart {
  part: BreakingPart;
  by: CompiledEntry[];
}

/** A breaking change of the report, with its distinct parts. */
interface Reviewed {
  identity: PartIdentity;
  /** Each distinct part, by the text that names its path, in the order the differ recorded them. */
  parts: Map<string, ReviewedPart>;
  /**
   * The parts at and below each path: the text of a path, to the parts
   * that path covers. The empty path, the whole change, covers each part.
   * One lookup thus gives what a named part covers, however many parts
   * the change has.
   */
  under: Map<string, ReviewedPart[]>;
}

/**
 * `report` with the approvals of `config` applied: `report` itself when
 * `config` gives no `allow` list, so a diff without approvals is the same
 * object as before. See the rules at the top of this file.
 */
export function applyDiffApprovals(report: DiffReport, config: unknown): DiffReport | DiffReportWithApprovals {
  const compiled = compileConfig(config);
  if (!compiled) return report;
  const { entries, invalid } = compiled;

  // Each change by the text of its identity. Two changes share one only for
  // a server template a document declares twice; an entry then covers both.
  const reviewed = new Map<number, Reviewed>();
  const byKey = new Map<string, { breaking: Reviewed[]; additive: number }>();
  report.changes.forEach((change, i) => {
    const identity = identityOf(CHANGE_SCHEMA[change.kind], change, change.kind);
    const key = JSON.stringify(identity);
    const group = byKey.get(key) ?? { breaking: [], additive: 0 };
    byKey.set(key, group);
    if (change.classification !== 'breaking') {
      group.additive++;
      return;
    }
    const parts: Reviewed['parts'] = new Map();
    const under: Reviewed['under'] = new Map();
    for (const part of breakingPartsOf(change)) {
      const prefixes = prefixIds(part);
      const id = prefixes.at(-1)!;
      if (parts.has(id)) continue;
      const record: ReviewedPart = { part, by: [] };
      parts.set(id, record);
      for (const prefix of prefixes) {
        const covered = under.get(prefix);
        if (covered) covered.push(record);
        else under.set(prefix, [record]);
      }
    }
    const review = { identity, parts, under };
    reviewed.set(i, review);
    group.breaking.push(review);
  });

  const unmatched: UnmatchedDiffApproval[] = [];
  const inactive: number[] = [];
  for (const entry of entries) {
    if (!entry.active) {
      inactive.push(entry.index);
      continue;
    }
    const miss = (why: string, part?: BreakingPart): void => {
      unmatched.push({
        index: entry.index,
        entry: { ...entry.identity },
        ...(part ? { part: partFragment(part) } : {}),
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
    const group = byKey.get(entry.key);
    if (!group) {
      miss('The report has no such change.');
      continue;
    }
    if (group.breaking.length === 0) {
      miss('The change is not breaking.');
      continue;
    }
    // A part is covered by the entry when the entry names the part or a
    // path above it. Each named path is one lookup, so the work is in
    // proportion to what the entry covers, not to the size of the change.
    for (const [id, named] of entry.patterns) {
      let covers = false;
      for (const review of group.breaking) {
        for (const record of review.under.get(id) ?? []) {
          covers = true;
          // The entries are read one at a time, so an entry that covers a
          // part through two of its paths is last in the list already.
          if (record.by.at(-1) !== entry) record.by.push(entry);
        }
      }
      if (!covers) miss('The change has no such part that breaks.', named);
    }
  }

  let approvedBreaking = 0;
  const changes: ReviewedChange[] = report.changes.map((change, i) => {
    const review = reviewed.get(i);
    if (!review) return change;
    const parts: BreakingPartApproval[] = [...review.parts.values()].map(({ part, by }) => ({
      part: partFragment(part),
      approved: by.length > 0,
      approvedBy: by.map(({ index, reason, issue }) => ({ index, reason, ...(issue !== undefined ? { issue } : {}) })),
    }));
    const approval: ChangeApproval = {
      approved: parts.length > 0 && parts.every((part) => part.approved),
      entry: { ...review.identity },
      parts,
    };
    if (approval.approved) approvedBreaking++;
    return { ...change, approval };
  });

  const approvals: DiffApprovals = { unmatched, invalid, inactive };
  return {
    ...report,
    changes,
    summary: { ...report.summary, approvedBreaking, unapprovedBreaking: reviewed.size - approvedBreaking },
    approvals,
  };
}

/** Whether `report` carries approvals: `diffSpecs` was given a `diff.allow` list. */
export function hasDiffApprovals(report: DiffReport | DiffReportWithApprovals): report is DiffReportWithApprovals {
  return 'approvals' in report && report.approvals !== undefined;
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
export function explainDiffApprovals(report: DiffReportWithApprovals): string[] {
  const lines: string[] = [];
  const counted = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

  const open = report.changes.filter((change) => change.approval && !change.approval.approved);
  if (open.length > 0) {
    lines.push(`${counted(open.length, 'breaking change is', 'breaking changes are')} not approved:`);
    for (const { approval } of open) {
      lines.push(`  ${identityText(approval!.entry)}`);
      for (const { part, approved } of approval!.parts) {
        if (!approved) lines.push(`    not approved: ${JSON.stringify(part)}`);
      }
    }
  }

  const { unmatched, invalid } = report.approvals;
  if (unmatched.length > 0) {
    lines.push('diff.allow has entries that approve nothing:');
    for (const { index, entry, part, why } of unmatched) {
      const named = part ? `, part ${JSON.stringify(part)}` : '';
      lines.push(`  diff.allow[${index}] (${identityText(entry)}${named}): ${why}`);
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
