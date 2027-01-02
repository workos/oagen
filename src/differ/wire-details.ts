import { isDeepStrictEqual as equal } from 'node:util';
import type { Operation, Webhook } from '../ir/types.js';
import { NAMED_SCHEMA_MAPS, SCHEMA_KEYWORDS, SCHEMA_LIST_KEYWORDS as lists } from '../utils/schema-shape.js';
import { compatibleCredentials } from './auth.js';
import { endpoints, headerAt, pathItemParameterKeys, responseAt, type Endpoint } from './endpoint-pointers.js';
import { unpairedParts } from './form-encoding.js';
import { Source } from './schema-pointers.js';
import { pairedServers } from './servers.js';
import { server as locateServer, servers } from './source-pointers.js';
import { contentVerdict, pairedMediaTypes, parameterVerdict, type Verdict } from './wire-content.js';
import {
  DECLARATION_MAPS as maps,
  NESTED_DECLARATIONS as nested,
  hasDefaultEntries,
  isAnnotation,
  isTextEntry,
  namesDeclaration,
  pairsByUrl,
} from './wire-keywords.js';
import {
  clientWrites,
  declarations,
  dispatchTables,
  object,
  values as allowedValues,
  type BodySite,
  type WireObject,
} from './wire-schema.js';
import type { WireChange, WireSpec } from './wire.js';

interface Site extends WireSpec {
  node: Operation | Webhook;
  operation: string;
}
type Compare = (a: Source, b: Source) => Verdict;
/** The parameters of the two documents that pair by location and name. */
type Named = [Map<string, Source>, Map<string, Source>];

function pointers(keyword: string, a?: Source, b?: Source) {
  return { keyword, ...(a && { oldPointer: a.pointer }), ...(b && { newPointer: b.pointer }) };
}

interface Edit {
  a: Source;
  b: Source;
  key: string;
  keyword: string;
  member?: { left?: Source; right?: Source };
  retained?: [number, number][];
  wrapsReference?: boolean;
  renamed?: string;
}

function location({ a, b, key, keyword, member, renamed }: Edit) {
  return member ? pointers(keyword, member.left, member.right) : pointers(keyword, a.at(key), b.at(renamed ?? key));
}

/** Make the name of an entry from its keyword and its pointers. Two
 * entries with the same name compare the same two values. */
const entryName = (edit: Edit) => JSON.stringify(location(edit));

// A required constant can identify a variant whose other fields changed.
// A value shared by multiple variants (such as a version) is not a tag.
// Read each variant as the compatibility check reads it: through its
// references, with its allOf members combined. Thus one member can
// require the property while another member gives its constant.
function uniqueTags(members: Source[]) {
  const tags = new Map<string, Source | undefined>();
  if (!members.length) return tags;
  const read = declarations(members[0].document);
  for (const member of members) {
    const { required, properties } = object(read(member.value));
    if (!Array.isArray(required)) continue;
    for (const [name, field] of Object.entries(object(properties))) {
      if (!required.includes(name)) continue;
      // Two members with different constants permit no value. The
      // combined field then has no constant, and gives no tag.
      const pins = allowedValues(object(read(field)), false);
      if (pins?.length !== 1 || typeof pins[0] === 'object') continue;
      const tag = JSON.stringify([name, pins[0]]);
      tags.set(tag, tags.has(tag) ? undefined : member);
    }
  }
  return tags;
}

const isSchemaObject = (member: Source) => !!member.value && typeof member.value === 'object';

const nameSet = (names: unknown[]) => [...new Set(names.filter((name) => typeof name === 'string'))].sort();

// A variant with no tag can have a key that stays the same when its other
// keywords change. Each key reads only the keywords of the variant itself.
// The order of this list is the order of use.
const stableKeys: ((member: Source) => unknown)[] = [
  (member) => {
    const title = member.at('title')?.value;
    return typeof title === 'string' && title ? title : undefined;
  },
  (member) => {
    const members = member.at('allOf')?.value;
    return Array.isArray(members) && members.length ? members : undefined;
  },
  // The order of the names is not a part of this key.
  (member) => {
    const required = member.at('required')?.value;
    const names = [Array.isArray(required) ? required : [], Object.keys(object(member.at('properties')?.value))];
    return names.some((list) => list.length) ? names.map(nameSet) : undefined;
  },
  (member) => {
    const types = [member.at('type')?.value].flat();
    return types.length && types.every((type) => typeof type === 'string') ? nameSet(types) : undefined;
  },
];

/** Pair the members of two lists. Give the index of each pair, in the
 * order of the old list. Tuple slots pair by position. The variants of a
 * union pair by content, for each length of the list: equal variants
 * first, then a tag, then an equal `$ref`, then equal `properties`, then
 * a stable key, then the document order. Thus a new variant, or a new
 * order, does not give a schema another counterpart. A variant that is
 * not an object (`true` or `false`) has no keyword to pair, so it pairs
 * only with an equal variant. A member with no pair is not in the result. */
export function retainedMembers(left: Source, right: Source, positional = false) {
  const before = left.entries().map(([, source]) => source);
  const after = right.entries().map(([, source]) => source);
  const oldSlots = new Set(before.keys());
  const newSlots = new Set(after.keys());
  const pairs: [number, number][] = [];
  function take(i: number, j: number) {
    pairs.push([i, j]);
    oldSlots.delete(i);
    newSlots.delete(j);
  }
  function pair(matches: (a: Source, b: Source) => boolean) {
    for (const i of oldSlots) {
      for (const j of newSlots) {
        if (!matches(before[i], after[j])) continue;
        take(i, j);
        break;
      }
    }
  }
  // A key pairs two variants only when no other variant that still has
  // no pair has that key, in the old list and in the new list. Thus a
  // small edit cannot move a variant to another counterpart.
  function pairByKey(read: (member: Source) => unknown) {
    const keyed = (members: Source[], slots: Set<number>) =>
      [...slots].flatMap((slot) => {
        const key = read(members[slot]);
        return key === undefined ? [] : [{ slot, key }];
      });
    const old = keyed(before, oldSlots);
    const next = keyed(after, newSlots);
    for (const { slot, key } of old) {
      const same = next.filter((entry) => equal(entry.key, key));
      if (same.length === 1 && old.filter((entry) => equal(entry.key, key)).length === 1) take(slot, same[0].slot);
    }
  }
  if (positional) pair(() => true);
  else {
    pair((a, b) => equal(a.value, b.value));
    // Most lists only have equal variants. The other steps read each variant.
    if (!oldSlots.size || !newSlots.size) return pairs;
    const tags = uniqueTags(after);
    const matches = new Map<Source, Source | undefined>();
    function link(a: Source, b: Source) {
      matches.set(a, matches.has(a) && matches.get(a) !== b ? undefined : b);
    }
    for (const [tag, a] of uniqueTags(before)) {
      const b = tags.get(tag);
      if (!a || !b) continue;
      link(a, b);
      link(b, a);
    }
    // Conflicting pins do not identify a unique counterpart.
    pair((a, b) => matches.get(a) === b && matches.get(b) === a);
    // A tag can be outside these two fields: in an allOf member, or
    // beside a reference to a shared base. Thus pair by tag first.
    for (const field of ['$ref', 'properties']) {
      pair((a, b) => !!a.at(field) && equal(a.at(field)?.value, b.at(field)?.value));
    }
    for (const read of stableKeys) pairByKey(read);
    pair((a, b) => isSchemaObject(a) && isSchemaObject(b));
  }
  // The order of the old list, whichever step gives a pair.
  return pairs.sort(([i], [j]) => i - j);
}

const compositions = ['oneOf', 'anyOf', 'allOf'];
/** The keywords that list the permitted values of a schema. */
const valueKeywords = ['enum', 'const'];

/** The keywords of a declaration that move into the new members of an
 * allOf list or of a union, or back. `coarse` holds the edits of the move
 * at the declaration. `inner` holds the edits between the declaration and
 * each member, and `moves` holds the moves that those members hold. */
interface Move {
  coarse: Edit[];
  inner: Edit[];
  moves: Move[];
}

/** List the keys that a member declares. Look behind its references and
 * in the members of its own lists: a member can hold a second move. */
function declaredKeys(member: Source, keys = new Set<string>(), seen = new Set<unknown>()) {
  for (let node: Source | undefined = member; node && !seen.has(node.value); node = node.target()) {
    seen.add(node.value);
    for (const [key, list] of node.entries()) {
      keys.add(key);
      if (compositions.includes(key)) for (const [, nested] of list.entries()) declaredKeys(nested, keys, seen);
    }
  }
  return keys;
}

/** Find a reference to one component in a list of members. Look through
 * nested unions and allOf lists, and through the components between them. */
function wrappedReference(
  members: Source | undefined,
  component: string,
  seen = new Set<unknown>(),
): Source | undefined {
  for (const [, member] of members?.entries() ?? []) {
    const child = member.target();
    if (child?.resolve().pointer === component) return child;
    for (const schema of child ? [member, child] : [member]) {
      if (seen.has(schema.value)) continue;
      seen.add(schema.value);
      for (const key of compositions) {
        const found = wrappedReference(schema.at(key), component, seen);
        if (found) return found;
      }
    }
  }
  return undefined;
}

/** A declaration that the walk pairs with a declaration of the other
 * document. `place` is its pointer in the site. A declaration behind a
 * reference has the place of that reference, so two uses of one component
 * have two places. */
interface Use {
  source: Source;
  place: string;
}

/** For each declaration of the old document, the declarations of the new
 * document that the walk pairs with it. Then the same for each declaration
 * of the new document. The keys are pointers. */
type Paired = [Map<string, Use[]>, Map<string, Use[]>];

/** Walk paired declarations, following bundled references. A shared or
 * recursive component contributes each edit only once per HTTP site.
 * Keys in a property map are names, even when named "description".
 * `moved` gets each move of a declaration into the members of a list.
 * `listed` names the entries of the document, for the walk of an operation.
 * That walk reaches a component through its references, and the comparison
 * of the two documents reads the same component. An annotation edit that
 * the document lists is thus not an edit of the operation.
 * `paired` gets each pair of declarations.
 * `named` gives the parameters of a path item: they pair by location and
 * name, so the walk does not read the `parameters` list of the path item.
 * `aliased` gets the two keys of each declaration that has another key in
 * the new document: a parent of this site, and a child with a new key. */
function edits(
  before: Source,
  after: Source,
  documentation: boolean,
  bodyOnly: boolean,
  inbound?: [Endpoint, Endpoint],
  moved: Move[] = [],
  listed?: ReadonlySet<string>,
  paired?: Paired,
  named?: Named,
  aliased: [string, string][] = [],
) {
  let found: Edit[] = [];
  let moves = moved;
  const seen = new Set<string>();
  const absentBefore = new Source(before.document, undefined, {});
  const absentAfter = new Source(after.document, undefined, {});
  const dispatched = new Set<string>();
  const waiting: (() => void)[] = [];
  const readers = new Map<WireObject, ReturnType<typeof declarations>>();
  // The target of each reference that the walk is behind, with its
  // document (0 is the old one) and the place of the reference.
  let bases: [side: number, target: string, place: string][] = [];
  // Give the place of a declaration in the site. Behind a reference, it
  // is the place of that reference and the path below the target.
  function place(node: Source, side: number) {
    const inside = bases.filter(([at, target]) => at === side && (node.pointer + '/').startsWith(target + '/'));
    const [, target, at] = inside.at(-1) ?? [side, '', ''];
    return at + node.pointer.slice(target.length);
  }
  // Read the types of a schema as the comparison reads them: behind its
  // references, with its allOf members combined.
  function combined(schema: Source) {
    let read = readers.get(schema.document);
    if (!read) readers.set(schema.document, (read = declarations(schema.document)));
    return object(read(schema.value));
  }
  const typeNames = (schema: Source) => [combined(schema).type].flat().filter((name) => typeof name === 'string');
  // A declaration can move into a new allOf member, or into the branches
  // of a new union, and a member can move back. The edits at the
  // declaration then hold the move and each edit inside it together. Pair
  // the declaration with each such member to find the edits inside. Do
  // that after the walk of the site: that walk then has each edit that it
  // can reach, and no pair of declarations is walked twice.
  function membersMoved(a: Source, b: Source, from: number, response: boolean | 'schema', excluded?: Set<string>) {
    for (const key of compositions) {
      const left = Array.isArray(a.at(key)?.value) ? a.at(key)!.entries() : [];
      const right = Array.isArray(b.at(key)?.value) ? b.at(key)!.entries() : [];
      // The members of allOf pair by position, so the last members are
      // new. A union moves only as a whole list.
      const paired = Math.min(left.length, right.length);
      if (left.length === right.length || (key !== 'allOf' && paired)) continue;
      const wrapped = right.length > left.length;
      const [plain, holder] = wrapped ? [a, b] : [b, a];
      const members = (wrapped ? right : left).slice(paired).map(([, member]) => member);
      const declared = members.map((member) => declaredKeys(member));
      const kept = holder.entries().map(([name]) => name);
      const names = plain.entries().map(([name]) => name);
      // Two or more branches of a union divide the values of the
      // declaration. A `const` is then an `enum` of one value.
      const divided = key !== 'allOf' && members.length > 1;
      const declares = (keys: Set<string>, name: string) =>
        keys.has(name) || (divided && valueKeywords.includes(name) && valueKeywords.some((other) => keys.has(other)));
      const movedKeys = names.filter(
        (name) => !isAnnotation(name) && !kept.includes(name) && declared.some((keys) => declares(keys, name)),
      );
      if (!movedKeys.length) continue;
      const roots = movedKeys.map((name) => plain.at(name)!.pointer + '/');
      const list = holder.at(key)!.pointer;
      const coarse = found.slice(from).filter((edit) => {
        const [here, there] = wrapped ? [edit.a, edit.b] : [edit.b, edit.a];
        if (here === plain) return movedKeys.includes(edit.key) || (key !== 'allOf' && edit.key === key);
        if (key === 'allOf' && there.pointer === list && Number(edit.key) >= paired) return true;
        return roots.some((root) => (here.pointer + '/').startsWith(root));
      });
      const types = typeNames(plain);
      const permitted = allowedValues(combined(plain), false);
      const move: Move = { coarse, inner: [], moves: [] };
      // The walk of the move is behind the same references as this pair.
      const entered = bases;
      moves.push(move);
      waiting.push(() => {
        found = move.inner;
        moves = move.moves;
        bases = entered;
        for (const [i, member] of members.entries()) {
          // A branch that takes no keyword of the declaration is another
          // alternative, such as `const: null`. The check of the move
          // tells if the union accepts the same values with it.
          if (key !== 'allOf' && !movedKeys.some((name) => declares(declared[i], name))) continue;
          // A keyword that stays at the declaration pairs there. A keyword
          // that this member does not declare is not in this member. The
          // same holds for each move inside this member.
          const apart = new Set(excluded);
          for (const name of names) if (kept.includes(name) || !declared[i].has(name)) apart.add(name);
          // Each branch of a union takes some types of a type list.
          const taken = typeNames(member);
          if (key !== 'allOf' && taken.length && taken.every((name) => types.includes(name))) apart.add('type');
          // Each branch takes some values of the declaration in the same way.
          const given = divided && allowedValues(combined(member), false);
          if (given && given.every((value) => permitted?.some((other) => equal(other, value))))
            for (const name of valueKeywords) apart.add(name);
          if (wrapped) visit(plain, member, undefined, response, apart);
          else visit(member, plain, undefined, response, apart);
        }
      });
    }
  }
  // A parent can reach a child without a forward reference. Follow the
  // same tables as the compatibility check at each schema use, before
  // walking its allOf bases. A named child's base does not dispatch.
  function children(left: Source, right: Source) {
    if (documentation) return;
    const before = dispatchTables(left.document, left.value);
    if (!before.length) return;
    const after = dispatchTables(right.document, right.value);
    for (const from of before) {
      const to =
        after.find((entry) => entry.key === from.key) ??
        (after.length === 1 && before.length === 1 ? after[0] : undefined);
      if (!to) continue;
      const pair = JSON.stringify([from.key, to.key]);
      if (dispatched.has(pair)) continue;
      dispatched.add(pair);
      const a = new Source(left.document).at('components', 'schemas')!;
      const b = new Source(right.document).at('components', 'schemas')!;
      // The site pairs two parents. They are one declaration with two keys
      // when no document has the key of the other document.
      if (from.key !== to.key && !a.at(to.key) && !b.at(from.key)) aliased.push([from.key, to.key]);
      const oldNames = new Set(from.mapping.values());
      const newNames = new Set(to.mapping.values());
      const removed: string[] = [];
      for (const name of oldNames) {
        if (newNames.delete(name)) {
          const x = a.at(name)!;
          const y = b.at(name)!;
          visit(x, y);
          children(x, y);
        } else if (!equal(a.at(name)?.value, b.at(name)?.value)) removed.push(name);
      }
      // An implicit rename is one change, with a pointer on each side.
      for (const key of removed) {
        const renamed = !b.at(key)
          ? [...newNames].find((name) => !a.at(name) && equal(a.at(key)?.value, b.at(name)?.value))
          : undefined;
        if (renamed) newNames.delete(renamed);
        if (renamed) aliased.push([key, renamed]);
        found.push({ a, b, key, keyword: 'schemas', renamed });
      }
      for (const key of newNames) {
        if (!equal(a.at(key)?.value, b.at(key)?.value)) found.push({ a, b, key, keyword: 'schemas' });
      }
    }
  }
  function visit(a: Source, b: Source, map?: string, response: boolean | 'schema' = false, excluded?: Set<string>) {
    const pair = JSON.stringify([a.pointer, b.pointer, map, response]);
    if (seen.has(pair)) return;
    seen.add(pair);
    paired?.forEach((uses, side) => {
      const [from, to] = side ? [b, a] : [a, b];
      uses.set(from.pointer, [...(uses.get(from.pointer) ?? []), { source: to, place: place(to, 1 - side) }]);
    });
    if (map === 'content') {
      // Pair media types as the HTTP compatibility check does. A key that
      // only has a new spelling keeps its declaration, so an edit below it
      // gets its own keyword and pointers. A different media range is a
      // change of the key: its removal and its addition are the edits.
      const kept = [new Set<string>(), new Set<string>()];
      const pairs = [...pairedMediaTypes(a.value, b.value)];
      for (const [oldMedia, newMedia] of pairs) {
        // A new spelling has one counterpart. When one key pairs with two
        // keys, each key keeps its own removal or addition entry.
        const single = pairs.every(([from, to]) => (from === oldMedia) === (to === newMedia));
        const respelled =
          single && oldMedia.essence === newMedia.essence && equal(oldMedia.parameters, newMedia.parameters);
        if (!documentation && !respelled) continue;
        visit(a.at(oldMedia.mediaType)!, b.at(newMedia.mediaType)!, undefined, response);
        if (respelled) [oldMedia, newMedia].forEach((media, side) => kept[side].add(media.mediaType));
      }
      if (documentation) return;
      for (const [side, source] of [a, b].entries()) {
        for (const [key] of source.entries()) {
          if (!kept[side].has(key)) found.push({ a, b, key, keyword: map });
        }
      }
      return;
    }
    const leftTarget = !map && a.target();
    const rightTarget = !map && b.target();
    // Follow a chain one hop at a time. Each intermediate reference
    // can impose its own constraints beside the referenced schema.
    let reference = leftTarget && !rightTarget ? a : rightTarget && !leftTarget ? b : undefined;
    // Wrapping a reference in a union changes its use site, at any depth.
    // Applying the wrapper to the component itself would make it refer
    // back to itself during isolation. Still compare the component on
    // both sides.
    let wrapper: string | undefined;
    if (reference) {
      const inline = reference === a ? b : a;
      const target = reference.resolve();
      for (const key of compositions) {
        if (reference.at(key)) continue;
        const other = wrappedReference(inline.at(key), target.pointer);
        if (!other) continue;
        // Each of the two components has the place of this declaration.
        const entered = bases;
        const [left, right] = leftTarget ? [leftTarget, other] : [other, rightTarget as Source];
        bases = [...bases, [0, left.pointer, place(a, 0)], [1, right.pointer, place(b, 1)]];
        visit(left, right, undefined, response);
        bases = entered;
        wrapper = key;
        reference = undefined;
        break;
      }
    }
    if (!wrapper && (leftTarget || rightTarget)) {
      // On inlining, match each sibling with its inline counterpart
      // here and leave the remaining keys to the referenced declaration.
      const skipped = reference ? new Set([...(excluded ?? []), ...reference.entries().map(([key]) => key)]) : excluded;
      // A target has the place of its reference.
      const entered = bases;
      if (leftTarget) bases = [...bases, [0, leftTarget.pointer, place(a, 0)]];
      if (rightTarget) bases = [...bases, [1, rightTarget.pointer, place(b, 1)]];
      visit(leftTarget || a, rightTarget || b, undefined, response, skipped);
      bases = entered;
    }
    const keys = new Set([...a.entries(), ...b.entries()].map(([key]) => key));
    const from = found.length;
    let unpaired: Set<string> | undefined;
    for (const key of keys) {
      if (excluded?.has(key) || (reference && !reference.at(key))) continue;
      if (bodyOnly && a === before && key !== 'content' && key !== 'required') continue;
      if (map && !namesDeclaration(map, key)) {
        // A key that names no declaration is an annotation of the map
        // object, such as an extension of `flows`. It has its own keyword.
        if (documentation && isAnnotation(key) && !equal(a.at(key)?.value, b.at(key)?.value)) {
          found.push({ a, b, key, keyword: key });
        }
        continue;
      }
      if (!map && key === '$ref') continue;
      if (!documentation && key === wrapper) {
        found.push({ a, b, key, keyword: key, wrapsReference: true });
        continue;
      }
      let left = a.at(key);
      let right = b.at(key);
      if (documentation && inbound && a === before && key === 'parameters') continue;
      // The value of a text entry is the text, such as the description of
      // a scope. The name is data: a scope that one document has is an
      // addition or a removal, and not a text edit.
      if (documentation && map && left && right && isTextEntry(map, left.value, right.value)) {
        if (!equal(left.value, right.value)) found.push({ a, b, key, keyword: map });
        continue;
      }
      // The servers of a list pair by `url`, as in the compatibility check.
      // A server with a new position keeps its pair, and each pointer of
      // an edit names the position in its own document.
      if (documentation && !map && pairsByUrl(key)) {
        for (const [i, j] of pairedServers(left?.value, right?.value)) visit(left!.at(i)!, right!.at(j)!);
        continue;
      }
      if (documentation && response === true && !map && key === 'headers') {
        for (const [name] of left?.entries() ?? []) {
          const oldHeader = headerAt(a, name);
          const newHeader = headerAt(b, name);
          if (oldHeader && newHeader) visit(oldHeader, newHeader, undefined, true);
        }
        continue;
      }
      const annotation = !map && (isAnnotation(key) || (documentation && response === 'schema' && key === 'default'));
      // Membership changes name individual properties. Array positions
      // belong to their own side, and reordering is not an edit.
      if (!map && !documentation && key === 'required' && (Array.isArray(left?.value) || Array.isArray(right?.value))) {
        const names = (list?: Source) => new Map(list?.entries().map(([, entry]) => [entry.value, entry]));
        const oldNames = names(left);
        const newNames = names(right);
        for (const [name, entry] of oldNames) {
          if (!newNames.has(name)) found.push({ a, b, key, keyword: key, member: { left: entry } });
        }
        for (const [name, entry] of newNames) {
          if (!oldNames.has(name)) found.push({ a, b, key, keyword: key, member: { right: entry } });
        }
        continue;
      }
      // An added or removed map can hold several independent edits.
      // Empty counterparts supply a path for isolated comparisons only.
      if (!map && (maps.has(key) || key === 'allOf')) {
        const empty = key === 'allOf' ? [] : {};
        left ??= new Source(a.document, undefined, empty, a.pointer + '/' + key);
        right ??= new Source(b.document, undefined, empty, b.pointer + '/' + key);
      }
      // A part with no entry in `encoding` has the default entry. A new
      // entry is thus no addition, and an annotation in it is an edit.
      // The entry of a part that only one document declares is not such
      // an entry: it belongs to the addition or the removal of the part.
      if (documentation && map && hasDefaultEntries(map)) {
        unpaired ??= unpairedParts(formSchema(a), formSchema(b));
        if (!unpaired.has(key)) {
          const at = '/' + key.replaceAll('~', '~0').replaceAll('/', '~1');
          left ??= new Source(a.document, undefined, {}, a.pointer + at);
          right ??= new Source(b.document, undefined, {}, b.pointer + at);
        }
      }
      const container = map || maps.has(key) || nested.has(key) || lists.has(key);
      // A new or removed response schema member can carry an annotation,
      // including a default on a nested allOf. Pair it with one stable
      // empty schema so following recursive references still terminates.
      if (documentation && response === 'schema' && container) {
        left ??= absentBefore;
        right ??= absentAfter;
      }
      if (
        container &&
        left?.value &&
        right?.value &&
        typeof left.value === 'object' &&
        typeof right.value === 'object'
      ) {
        // Pair the variants of a union for each length of the list: the
        // order of the variants is not a change. The members of allOf
        // pair by position, as the slots of a tuple do.
        let retained: [number, number][] | undefined;
        let size = 0;
        if (!documentation && !map && key !== 'allOf' && lists.has(key)) {
          const [before, after] = [left.value, right.value];
          if (Array.isArray(before) && Array.isArray(after)) {
            retained = retainedMembers(left, right, key === 'prefixItems');
            size = Math.max(before.length, after.length);
            // When each pair is in place, the walk by index gives the same pairs.
            if (before.length === after.length && retained.every(([i, j]) => i === j)) retained = undefined;
          }
        }
        if (retained) {
          for (const [i, j] of retained) {
            visit(left.at(i)!, right.at(j)!, undefined, response);
            children(left.at(i)!, right.at(j)!);
          }
          // A list that only has a new order has a counterpart for each
          // member, and thus no membership edit. Revert membership last
          // so nested edits still use their own indices.
          if (retained.length < size) found.push({ a, b, key, keyword: key, retained });
        } else {
          const schema = map
            ? NAMED_SCHEMA_MAPS.has(map) || (lists.has(map) && map !== 'allOf')
            : key === 'schema' || SCHEMA_KEYWORDS.has(key);
          if (schema) children(left, right);
          visit(
            left,
            right,
            !map && (maps.has(key) || lists.has(key)) ? key : undefined,
            response && !map && key === 'schema'
              ? 'schema'
              : response || (!map && key === (inbound ? 'requestBody' : 'responses')),
          );
        }
      } else if (annotation === documentation && !equal(left?.value, right?.value)) {
        const edit = { a, b, key, keyword: map ?? key };
        // A default that the API sends is an edit of each operation that
        // sends it, also when the entries of the document hold it.
        if (!isAnnotation(key) || !listed?.has(entryName(edit))) found.push(edit);
      }
    }
    // A reference pairs its keywords at its target, and a reference that
    // moves into a list has its own edit.
    if (!map && !documentation && !leftTarget && !rightTarget) membersMoved(a, b, from, response, excluded);
  }
  // The exclusion holds behind the reference of a path item too.
  visit(before, after, undefined, false, named && new Set(['parameters']));
  for (const [name, param] of named?.[0] ?? []) {
    const next = named?.[1].get(name);
    if (next) visit(param, next);
  }
  if (documentation && inbound) {
    // Pair inherited and reordered parameters just as the wire verdict does.
    for (const [name, param] of inbound[0].parameters) {
      const next = inbound[1].parameters.get(name);
      if (next) visit(param, next, undefined, true);
    }
  }
  const site = found;
  // A walk of a move can find a second move. The list grows in the loop.
  for (const walk of waiting) walk();
  return site;
}

const parts = (pointer: string) =>
  pointer
    .split('/')
    .slice(1)
    .map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'));
const tokens = (source: Source) => parts(source.pointer);

/** Read the schema beside an `encoding` map: the schema of its media type. */
function formSchema(encoding: Source) {
  const media = new Source(encoding.document).at(...tokens(encoding).slice(0, -1));
  return { document: encoding.document, schema: media?.at('schema')?.value };
}

// A value from one document can refer to declarations that the other
// document does not have. Bring along only the missing declarations it
// depends on. Existing components retain their own edits for separate
// comparison.
function supplyReferences(root: WireObject, donor: WireObject, values: unknown[]) {
  const pending = new Set(values);
  const destination = new Source(root);
  // A reference may point inside an existing component. Copy only the
  // first missing declaration and keep the surrounding edits intact.
  function supply(target: Source) {
    const path = tokens(target);
    if (destination.at(...path)) return;
    let node = root;
    let source = new Source(donor);
    for (const [i, key] of path.entries()) {
      source = source.at(key)!;
      const local = Object.hasOwn(node, key) ? node[key] : undefined;
      // Create the components and schemas maps without unrelated entries.
      if (i >= 2 && local === undefined) {
        Object.defineProperty(node, key, { value: source.value, enumerable: true, configurable: true });
        pending.add(source.value);
        pending.add(target.value);
        return;
      }
      if (local !== undefined && (!local || typeof local !== 'object')) return;
      node[key] = Array.isArray(local) ? local.slice() : { ...object(local) };
      node = node[key] as WireObject;
    }
  }
  for (const entry of pending) {
    if (!entry || typeof entry !== 'object') continue;
    const target = new Source(donor, undefined, entry).target();
    if (target?.pointer.startsWith('/components/schemas/')) supply(target);
    for (const child of Object.values(entry)) pending.add(child);
  }
}

// One alias object for each key: the comparison finds a cycle by the
// identity of a schema. The reference reads back as the same key.
const aliases = new Map<string, WireObject>();
function alias(key: string) {
  const token = key.replaceAll('%', '%25').replaceAll('~', '~0').replaceAll('/', '~1');
  let schema = aliases.get(key);
  if (!schema) aliases.set(key, (schema = { $ref: '#/components/schemas/' + token }));
  return schema;
}

/** Give the document of one site the keys that the other document has
 * for its declarations. The two documents can give one declaration two
 * keys: a parent that the site reaches by each key, or a child with a new
 * key. A value that goes from one document to the other names the key of
 * its own document. That key is an alias here: a plain reference, which is
 * no child, no parent and no base of its own. Thus the value finds the
 * declaration of this document, and no second copy of it comes with the
 * value. No reference of this document names the alias, so the alias
 * changes no verdict of the document. */
function withKeys(site: Source, aliased: [string, string][], reverse: boolean) {
  if (!aliased.length) return site;
  const root = { ...site.document };
  const components: WireObject = (root.components = { ...object(root.components) });
  const schemas: WireObject = (components.schemas = { ...object(components.schemas) });
  for (const [before, after] of aliased) {
    const [own, other] = reverse ? [after, before] : [before, after];
    if (Object.hasOwn(schemas, other)) continue;
    Object.defineProperty(schemas, other, { value: alias(own), enumerable: true, configurable: true });
  }
  return new Source(root).at(...tokens(site))!;
}

/** List the pointers that the references below one site name. Do not
 * look inside `skipped`, which can only refer to itself. With `dispatched`,
 * also read the children that a parent dispatches to, as the comparison
 * does. Dispatch is not a reference, so a child is not a target for it. */
function referenceTargets(site: Source, skipped?: unknown, dispatched = false) {
  const targets = new Set<string>();
  const bases = new Set<unknown>();
  const pending = new Set<unknown>([site.value]);
  for (const value of pending) {
    if (!value || typeof value !== 'object' || value === skipped) continue;
    const target = new Source(site.document, undefined, value).target();
    if (target) pending.add(target.value);
    if (target) targets.add(target.pointer);
    for (const child of Object.values(value)) pending.add(child);
    if (!dispatched) continue;
    // `dispatchTables` reads the allOf members of an inline wrapper, and
    // not those of a named child. Thus, do not ask it about a member, or
    // about the target of a member.
    const base = bases.has(value);
    if (base && target) bases.add(target.value);
    const members = object(value).allOf;
    if (Array.isArray(members)) for (const member of members) bases.add(member);
    if (base) continue;
    for (const { mapping, schemas } of dispatchTables(site.document, value)) {
      for (const name of mapping.values()) pending.add(schemas[name]);
    }
  }
  return targets;
}

// The split examines one site at a time, so keep one site for each document,
// without the dispatched children and with them.
const reached = [false, true].map(() => new WeakMap<object, { site: string; targets: Set<string> }>());

/** Tell if a reference that the site reaches points to a declaration, or
 * into it. An isolated document adds no such reference to its original,
 * so read the isolated document only when the original has one. */
function referenced(site: Source, declaration?: Source, dispatched = false) {
  if (!declaration) return false;
  const { document, pointer } = declaration;
  const names = (targets: Set<string>) =>
    [...targets].some((target) => target === pointer || target.startsWith(pointer + '/'));
  const cache = reached[Number(dispatched)];
  let original = cache.get(document);
  if (original?.site !== site.pointer) {
    const source = new Source(document).at(...tokens(site));
    original = { site: site.pointer, targets: source ? referenceTargets(source, undefined, dispatched) : new Set() };
    cache.set(document, original);
  }
  if (!names(original.targets)) return false;
  const current = new Source(site.document).at(...tokens(declaration));
  return names(referenceTargets(site, current?.value, dispatched));
}

/** Apply just one edit to a private copy of the path to its parent.
 * Keep the rest of the document shared, including references and the
 * constraints surrounding the edit. Never modify either bundled input.
 * With `supply`, also bring the declarations that the new value refers to.
 * With `alone`, the caller compares the result with `site` to get the
 * verdict of this edit only. */
function withEdit(
  site: Source,
  { a, b, key, member, retained, wrapsReference, renamed, keyword }: Edit,
  reverse = false,
  supply = false,
  alone = false,
) {
  const parent = reverse ? b : a;
  const targetKey = reverse ? key : (renamed ?? key);
  const replacement = (reverse ? a : b).at(targetKey);
  const root = { ...site.document };
  let node: WireObject = root;
  for (const token of tokens(parent)) {
    const child = node[token];
    if (Array.isArray(child)) node[token] = child.slice();
    else if (child === undefined && token === 'allOf' && Array.isArray(parent.value)) node[token] = [];
    else node[token] = { ...object(child) };
    node = node[token] as WireObject;
  }
  // A child with a new key keeps its other key as an alias in a group of
  // edits. A reference to that key then follows the child, and has a
  // target. The edit alone has the child with one key only, as before.
  if (renamed && alone) delete node[reverse ? renamed : key];
  else if (renamed) {
    Object.defineProperty(node, reverse ? renamed : key, {
      value: alias(targetKey),
      enumerable: true,
      configurable: true,
    });
  }
  if (wrapsReference) {
    if (replacement) delete node.$ref;
    else node.$ref = (reverse ? a : b).at('$ref')!.value;
  }
  if (retained && Array.isArray(replacement?.value) && Array.isArray(node[key])) {
    // Isolate the change in membership without replacing edits inside
    // retained schemas, including edits already reverted on the residual.
    const list = replacement.value.slice();
    for (const [i, j] of retained) list[reverse ? i : j] = node[key][reverse ? j : i];
    node[key] = list;
    const kept = new Set(retained.map(([i, j]) => (reverse ? i : j)));
    supplyReferences(
      root,
      replacement.document,
      list.filter((_, i) => !kept.has(i)),
    );
  } else if (member) {
    const added = reverse ? member.left : member.right;
    const removed = reverse ? member.right : member.left;
    const list = node[key];
    const values = Array.isArray(list) ? list : [];
    node[key] = added ? [...values, added.value] : values.filter((name) => name !== removed?.value);
  } else if (Array.isArray(node)) {
    // An empty allOf member imposes no constraints. Keep indices stable
    // across multiple edits, including a newly introduced list.
    while (node.length < Number(key)) node.push({});
    node[Number(key)] = replacement?.value ?? {};
  } else if (replacement) {
    Object.defineProperty(node, targetKey, { value: replacement.value, enumerable: true, configurable: true });
    if (keyword === 'schemas') supplyReferences(root, replacement.document, [replacement.value]);
  } else if (!wrapsReference && keyword !== 'schemas' && referenced(site, parent.at(key), true)) {
    // A new variant can point into a declaration that another edit adds.
    // Keep a declaration that a reference of this site still needs. Its
    // removal would leave that reference with no target, and the missing
    // target would make an additive edit look like a break. The comparison
    // reads each child that a parent dispatches to, so a reference in such
    // a child needs the declaration too. A dispatched child is not such a
    // declaration itself: its removal is the membership edit.
    return site;
  } else if (alone && keyword === 'schemas' && referenced(site, parent.at(key), true)) {
    // The membership edit alone is a different case. A reference that the
    // comparison reads can need the child. Then the removal gives that
    // reference no target, and the verdict is not that of the membership
    // edit. Give no verdict from this document. The other document gets
    // the child and gives the verdict.
    return site;
  } else delete node[key];
  if (supply && replacement) supplyReferences(root, replacement.document, [replacement.value]);
  return new Source(root).at(...tokens(site))!;
}

/** List the edits that keep the declaration of an edit in one document:
 * the value that such an edit has in that document refers to the
 * declaration, or into it. The other value of such an edit does not. */
function holders(site: Source, edit: Edit, reverse: boolean, others: Edit[]) {
  const declaration = (reverse ? edit.b : edit.a).at(edit.key);
  if (!declaration) return [];
  const inside = (pointer: string) => pointer === declaration.pointer || pointer.startsWith(declaration.pointer + '/');
  return others.filter((other) => {
    const value = new Source(site.document).at(...tokens(reverse ? other.b : other.a), other.key);
    return !!value && [...referenceTargets(value)].some(inside);
  });
}

/** List the schemas that a `discriminator` edit gives a mapping key, and
 * the schemas that it takes a key from. Such a key is in one of the two
 * mappings only. A key that the two mappings have is not in the list,
 * also when it selects another schema. Read each key as the comparison
 * reads it: a bare name and an alias give the schema that the key selects,
 * and a key with no schema gives nothing. */
function keyedChildren({ a, b, key, keyword }: Edit) {
  const names = new Set<string>();
  if (keyword !== 'discriminator') return names;
  const sides = [a, b].map((parent) => ({
    written: object(object(parent.at(key)?.value).mapping),
    // Take the table of this parent, and not the table of one of its bases.
    table: dispatchTables(parent.document, parent.value).find((table) => table.schemas[table.key] === parent.value),
  }));
  for (const [own, other] of [sides, [sides[1], sides[0]]]) {
    for (const value of Object.keys(own.written)) {
      const name = own.table?.mapping.get(value);
      if (name !== undefined && !Object.hasOwn(other.written, value)) names.add(name);
    }
  }
  return names;
}

/** Tell if the key of an edit is an entry of a map or of a list. Each such
 * entry has its own edit, so the key is a name or an index then, also
 * when a property has the name of a keyword, such as "properties". */
const isEntry = ({ key, keyword }: Edit) => maps.has(keyword) || (lists.has(keyword) && key !== keyword);

/** Give the place of the declaration that gives an edit its value: the new
 * declaration, or with `reverse` the old one. The place is the path of the
 * declaration in the site. Thus a declaration behind a reference is where
 * the reference is. For an entry of a map or of a list, it is the
 * declaration that has the map or the list. */
function giver(edit: Edit, reverse: boolean, paired?: Paired) {
  const [to, from] = reverse ? [edit.b, edit.a] : [edit.a, edit.b];
  const use = paired?.[Number(reverse)].get(to.pointer)?.find(({ source }) => source.pointer === from.pointer);
  const path = parts(use?.place ?? from.pointer);
  return isEntry(edit) ? path.slice(0, -1) : path;
}

const position = /^\d+$/;

/** List the keywords of the lists between two declarations that pair with
 * one declaration of the other document. Each of the two is then a member
 * of such a list, or a member of a member. The rules of two allOf members
 * apply together. Each branch of a union has its own rules. */
function listsBetween(left: string[], right: string[]) {
  let start = 0;
  while (start < left.length && left[start] === right[start]) start++;
  // Two members of one list differ in their index. Start at their keyword.
  if (position.test(left[start] ?? '') && position.test(right[start] ?? '') && compositions.includes(left[start - 1]))
    start--;
  let end = 0;
  while (end < Math.min(left.length, right.length) - start && left.at(-1 - end) === right.at(-1 - end)) end++;
  // A member is a keyword and an index. Do not divide the two.
  if ((left.length - start - end) % 2) end--;
  const between = [left, right].flatMap((path) => path.slice(start, path.length - end));
  const members = between.every((token, i) => (i % 2 ? position.test(token) : compositions.includes(token)));
  return end >= 0 && members ? between.filter((_, i) => i % 2 === 0) : [];
}

/** Make the edit that puts the value of an edit into a new allOf member
 * of its declaration. The value is a keyword of a schema, a property of
 * a schema, or a member of its allOf list. */
function asMember(site: Source, edit: Edit, reverse: boolean) {
  const { a, b, key, keyword, member, retained, wrapsReference, renamed } = edit;
  const [to, from] = reverse ? [b, a] : [a, b];
  const value = from.at(key);
  if (!value || member || retained || wrapsReference || renamed) return undefined;
  const entry = isEntry(edit);
  if (entry && keyword !== 'allOf' && keyword !== 'properties' && keyword !== 'patternProperties') return undefined;
  const rule = !entry
    ? { [key]: value.value }
    : keyword === 'allOf'
      ? value.value
      : { [keyword]: { [key]: value.value } };
  const owner = entry ? to.pointer.slice(0, to.pointer.lastIndexOf('/')) : to.pointer;
  const members = new Source(to.document, undefined, [], owner + '/allOf');
  const present = new Source(site.document).at(...tokens(members))?.value;
  const at = String(Array.isArray(present) ? present.length : 0);
  const donor = new Source(from.document, undefined, { [at]: rule });
  return reverse
    ? { a: donor, b: members, key: at, keyword: 'allOf' }
    : { a: members, b: donor, key: at, keyword: 'allOf' };
}

/** Apply edits one after the other, or revert them. A declaration can
 * move into two members of one allOf list, and the two members can give
 * one keyword of it. Both values apply. Thus the second value goes into
 * a new allOf member of the declaration, and it does not replace the
 * first value. The order of the members then does not change the result.
 * With `paired`, a member behind a reference is where its reference is. */
function applier(reverse: boolean, supply: boolean, paired?: Paired) {
  const written = new Map<string, Edit>();
  const source = (edit: Edit) => giver(edit, reverse, paired);
  return (site: Source, edit: Edit) => {
    const id = JSON.stringify([(reverse ? edit.b : edit.a).pointer, edit.key, edit.keyword]);
    const first = written.get(id);
    if (!first) written.set(id, edit);
    const between = first && first !== edit ? listsBetween(source(first), source(edit)) : [];
    const both = between.length > 0 && between.every((list) => list === 'allOf');
    return withEdit(site, (both && asMember(site, edit, reverse)) || edit, reverse, supply);
  };
}

/** List the edits that one document has no place for: the old document,
 * which takes the new value of each edit, or with `reverse` the new
 * document, which takes the old value. A declaration has one place for a
 * keyword, and two cases give that place two values:
 * - Two branches of one union give different values to one keyword of a
 *   declaration. Each branch has its own rules.
 * - Two declarations that are not members of one list pair with one
 *   declaration, such as a shared component, and they do not agree on the
 *   value. One of the two can have no edit there.
 * The other document has a place for each such value. Two allOf members
 * are not such a case: the two values apply together (see `applier`). */
function unheld(edits: Edit[], reverse: boolean, paired: Paired) {
  const found = new Set<Edit>();
  const given = new Map<string, [Edit, string[], unknown][]>();
  for (const edit of edits) {
    const [to, from] = reverse ? [edit.b, edit.a] : [edit.a, edit.b];
    const name = reverse ? edit.member?.left : edit.member?.right;
    const value = edit.member ? name?.value : from.at(edit.key)?.value;
    const id = JSON.stringify([to.pointer, edit.key, edit.keyword]);
    const source = giver(edit, reverse, paired);
    const others = given.get(id) ?? [];
    for (const [other, path, held] of others) {
      if (equal(value, held) || !listsBetween(path, source).some((list) => list !== 'allOf')) continue;
      found.add(edit).add(other);
    }
    given.set(id, [...others, [edit, source, value]]);
    // A required name is one entry of a list. Read if a declaration has it.
    const entry = (edit.member?.left ?? edit.member?.right)?.value;
    const gives = (side: Source) =>
      edit.member ? [side.at(edit.key)?.value].flat().includes(entry) : side.at(edit.key)?.value;
    // A reference and its target have one place: they are one use.
    for (const other of paired[Number(reverse)].get(to.pointer) ?? []) {
      const path = isEntry(edit) ? parts(other.place).slice(0, -1) : parts(other.place);
      if (equal(path, source) || listsBetween(path, source).length) continue;
      if (!equal(gives(other.source), gives(from))) found.add(edit);
    }
  }
  return found;
}

/** Bring the two documents of a site to one state. Apply the edits that
 * `applied` selects to the old document, and revert the other edits in the
 * new document. */
function between(a: Source, b: Source, edits: Edit[], applied: (edit: Edit) => boolean, paired: Paired) {
  const old = edits.filter(applied).reduce(applier(false, true, paired), a);
  const next = edits.filter((edit) => !applied(edit)).reduce(applier(true, true, paired), b);
  return [old, next] as const;
}

/** Judge one edit in the surroundings of the document that has no place
 * for it. The other document gives those surroundings: the new document
 * with each edit reverted (`reverse`) has the old state, and the old
 * document with each edit applied has the new state. That document must
 * have a place for each edit. */
function elsewhere(
  a: Source,
  b: Source,
  all: Edit[],
  edit: Edit,
  reverse: boolean,
  compare: Compare,
  paired: Paired,
  apart: Set<Edit>[],
) {
  if (apart[Number(reverse)].size) return undefined;
  const state = (edits: Edit[]) => edits.reduce(applier(reverse, true, paired), reverse ? b : a);
  const whole = state(all);
  const without = state(all.filter((other) => other !== edit));
  return reverse ? compare(whole, without) : compare(without, whole);
}

/** List a group, then the group without one edit, then without two edits.
 * A larger group gives only itself, so the search stays small. */
function* withoutSome(group: Edit[]) {
  yield group;
  if (group.length > 8) return;
  for (let i = 0; i < group.length; i++) yield group.filter((_, at) => at !== i);
  for (let i = 0; i < group.length; i++) {
    for (let j = i + 1; j < group.length; j++) yield group.filter((_, at) => at !== i && at !== j);
  }
}

// A rewrite can span several keywords of one declaration and of its
// subschemas. One half of it alone can look like a break (for example,
// a new anyOf before the removal of enum). A real edit can change the
// same declaration. Thus, for each declaration, find the largest group
// of edits that is no change in both surroundings.
function equivalentRewrites(a: Source, b: Source, all: Edit[], compare: Compare, paired: Paired, apart: Set<Edit>[]) {
  const apply = (group: Edit[]) => group.reduce(applier(false, false, paired), a);
  const revert = (group: Edit[]) => group.reduce(applier(true, false, paired), b);
  const whole = compare(a, b);
  // Each ancestor of an edited declaration is a possible scope of a rewrite.
  const scopes = new Set<string>();
  for (const { a: parent } of all) {
    let scope = parent.pointer;
    while (!scopes.has(scope)) {
      scopes.add(scope);
      scope = scope.slice(0, Math.max(0, scope.lastIndexOf('/')));
    }
  }
  const order = new Map(all.map((edit, i) => [edit, i]));
  const unchanged = new Set<Edit>();
  const tried = new Set<string>();
  // Start at the deepest declaration. Examine its own keywords before
  // the edits of its subschemas.
  for (const scope of [...scopes].sort((x, y) => y.length - x.length)) {
    for (const own of [true, false]) {
      const pending = all.filter((edit) => !unchanged.has(edit));
      const group = pending.filter(
        (edit) => edit.a.pointer === scope || (!own && edit.a.pointer.startsWith(scope + '/')),
      );
      const id = group.map((edit) => order.get(edit)).join();
      if (group.length < 2 || tried.has(id)) continue;
      tried.add(id);
      for (const rewrite of withoutSome(group)) {
        const rest = pending.filter((edit) => !rewrite.includes(edit));
        if (rewrite.length < 2 || !rest.length) continue;
        const applied = apply(rewrite);
        const reverted = revert(rewrite);
        if (compare(a, applied) || compare(reverted, b)) continue;
        // Keep the site verdict authoritative. The other edits must give
        // that verdict without the rewrite. A document that has no place
        // for one of them cannot take them. The other document without
        // the rewrite has the same state.
        const [old, next] = apart.map((set) => rest.some((edit) => set.has(edit)));
        if (compare(a, old ? reverted : apply(rest)) !== whole) continue;
        if (compare(next ? applied : revert(rest), b) !== whole) continue;
        for (const edit of rewrite) unchanged.add(edit);
        break;
      }
    }
  }
  return unchanged;
}

/** Put the edits inside a move where the first edit of the move is. Two
 * lists of one declaration can share an edit, and an earlier move can
 * take it. A move with no edit in the list gives nothing. */
function withInside(edits: Edit[], move: Move, inner: Edit[]) {
  const coarse = new Set(move.coarse);
  const first = edits.findIndex((edit) => coarse.has(edit));
  if (first < 0) return undefined;
  return edits.flatMap((edit, i) => (i === first ? inner : coarse.has(edit) ? [] : [edit]));
}

/** List the edits inside a move, and inside each move of its members. */
function deepest(move: Move): Edit[] {
  return move.moves.reduce((edits, nested) => withInside(edits, nested, deepest(nested)) ?? edits, move.inner);
}

/** Tell if the two documents have the declaration of an edit at one
 * pointer. A member of a new list is at another pointer than the old
 * declaration, and so is each declaration below the member. */
const inPlace = ({ a, b }: Edit) => a.pointer === b.pointer;

/** List the edits inside a move that are in no member of it: the walk of
 * the move found them behind a reference, in a component that the two
 * documents have at one pointer. Such a component did not move. List
 * the moves in such components too. */
function behind(move: Move, found: { edits: Edit[]; moves: Move[] } = { edits: [], moves: [] }) {
  found.edits.push(...move.inner.filter(inPlace));
  for (const nested of move.moves) {
    if (nested.coarse.length && nested.coarse.every(inPlace)) found.moves.push(nested);
    else behind(nested, found);
  }
  return found;
}

/** Give each edit of a move that stays at its declaration the edits of
 * that move. They are one change. An edit can be in two such moves: two
 * lists of one declaration share it. The two moves are one change then,
 * because no part of that change has the shared edit to itself. */
function staying(moves: Move[], all: Edit[]) {
  const listed = new Set(all);
  const parts = new Map<Edit, Edit[]>();
  const pending = [...moves];
  for (const move of pending) {
    pending.push(...move.moves);
    const group = move.coarse.filter((edit) => listed.has(edit));
    if (group.length < 2) continue;
    const joined = new Set(group.flatMap((edit) => [edit, ...(parts.get(edit) ?? [])]));
    const change = all.filter((edit) => joined.has(edit));
    for (const edit of change) parts.set(edit, change);
  }
  return parts;
}

/** A real edit can be inside a part that moves into a new allOf member,
 * or into the branches of a new union. Then the edits at the declaration
 * hold the move and the real edit together. Replace them by the edits
 * inside the move when the move is then no change: the edits inside,
 * with the other edits of the site, give each document from the other
 * document. Those edits must also give the site verdict in the two
 * surroundings, because the comparison is not transitive. The last list
 * that passes this check holds each edit that the report can list, so a
 * skipped move hides no break. A member can hold a second move. Thus try
 * the edits inside all the moves of a declaration first, then the edits
 * inside the outermost move only. A move that stays at its declaration
 * keeps the edits inside its members to itself. An edit that the walk of
 * the move found in a component that did not move is no part of the move:
 * it goes into the list, after the edits of the move. */
function editsInMoves(a: Source, b: Source, all: Edit[], moves: Move[], compare: Compare, paired: Paired) {
  if (!moves.length) return all;
  const whole = compare(a, b);
  // Give the verdict of the two steps from the old document to the new
  // one, through the two documents of one state. An additive step and a
  // breaking step can give each verdict together.
  const steps = ([old, next]: readonly [Source, Source]) => {
    const first = old === a ? undefined : compare(a, old);
    const last = next === b ? undefined : compare(next, b);
    return first && last && first !== last ? whole : (first ?? last);
  };
  let edits = all;
  const pending = [...moves];
  for (const move of pending) {
    let taken = false;
    for (const inner of move.moves.length ? [deepest(move), move.inner] : [move.inner]) {
      const next = withInside(edits, move, inner);
      // The site has a verdict, so one edit stays in the list.
      if (!next?.length) continue;
      // Each document takes the edits that it has a place for, and the
      // other document takes the other edits. An edit with no place in
      // the two documents has no check.
      const [old, last] = [false, true].map((reverse) => unheld(next, reverse, paired));
      if (next.some((edit) => old.has(edit) && last.has(edit))) continue;
      const applied = between(a, b, next, (edit) => !old.has(edit), paired);
      const reverted = between(a, b, next, (edit) => last.has(edit), paired);
      if (compare(...applied) || compare(...reverted)) continue;
      if (steps(applied) !== whole || steps(reverted) !== whole) continue;
      edits = next;
      taken = true;
      // The moves of the members are still in the list after the second try.
      if (inner === move.inner) pending.push(...move.moves);
      break;
    }
    if (taken) continue;
    // A move in a component that did not move gets its own check.
    const kept = behind(move);
    const fresh = kept.edits.filter((edit) => !edits.includes(edit));
    const last = Math.max(...move.coarse.map((edit) => edits.indexOf(edit)));
    const at = last < 0 ? edits.length : last + 1;
    edits = [...edits.slice(0, at), ...fresh, ...edits.slice(at)];
    pending.push(...kept.moves);
  }
  return edits;
}

/** Keep the site verdict authoritative. For multiple edits check each
 * against both surroundings: one can, for example, tighten a request
 * field while another widens its sibling. Never downgrade a site break
 * merely because a combination of edits resists isolation. */
function split(
  change: WireChange,
  keyword: string,
  before?: Source,
  after?: Source,
  compare?: Compare,
  inbound?: [Endpoint, Endpoint],
  listed?: ReadonlySet<string>,
  named?: Named,
): WireChange[] {
  if (before && after && (compare || change.classification === 'documentation')) {
    const moves: Move[] = [];
    const paired: Paired = [new Map(), new Map()];
    const aliased: [string, string][] = [];
    const found = edits(
      before,
      after,
      change.classification === 'documentation',
      change.kind === 'request-body-changed' || change.kind === 'response-body-changed',
      inbound,
      moves,
      listed,
      paired,
      named,
      aliased,
    );
    // For the comparisons, each document knows the key that the other
    // document has for one of its declarations. See `withKeys`.
    const a = compare ? withKeys(before, aliased, false) : before;
    const b = compare ? withKeys(after, aliased, true) : after;
    // An edit inside a schema that only moves has its own entry.
    const all = compare ? editsInMoves(a, b, found, moves, compare, paired) : found;
    // A document judges only the edits that it has a place for.
    const apart = [false, true].map((reverse) => (compare ? unheld(all, reverse, paired) : new Set<Edit>()));
    const atDeclaration = staying(moves, all);
    const unchanged = compare && all.length > 2 ? equivalentRewrites(a, b, all, compare, paired, apart) : undefined;
    // One edit beside a rewrite is the complete change. It takes the
    // site verdict without isolation, as the only edit of a site does.
    const pending = all.filter((edit) => !unchanged?.has(edit));
    const details: WireChange[] = [];
    const needed: Edit[] = [];
    const breaks: Edit[] = [];
    const keyed: [Edit, Edit[]][] = [];
    let applied = a;
    let residual = b;
    const apply = applier(false, true, paired);
    const revert = applier(true, true, paired);
    for (const edit of pending) {
      let classification = change.classification;
      if (compare && pending.length > 1) {
        // Judge the edit alone in each document. When no document can judge
        // a dispatched child that way, remove the child as a group does.
        // An edit with no isolated document gives no verdict from that
        // document. The same holds for a group that has such an edit.
        // A document with no place for the edit does not judge it: the
        // other document judges the edit in those surroundings.
        const lacks = apart.map((set) => set.has(edit));
        const other = (reverse: boolean) => elsewhere(a, b, all, edit, reverse, compare, paired, apart);
        const verdicts = (group: Edit[], alone: boolean) => {
          const isolate = (site: Source, reverse: boolean) => {
            let isolated = site;
            for (const part of group) {
              const next = withEdit(isolated, part, reverse, false, alone);
              if (next === isolated) return site;
              isolated = next;
            }
            return isolated;
          };
          return [
            lacks[0] && !lacks[1] ? other(true) : compare(a, isolate(a, false)),
            lacks[1] && !lacks[0] ? other(false) : compare(isolate(b, true), b),
          ];
        };
        let [first, last] = verdicts([edit], true);
        if (!first && !last && edit.keyword === 'schemas') [first, last] = verdicts([edit], false);
        if (!first && !last) continue;
        // A mapping key and the child that it names are one change, and
        // only one document has the child. The key alone gives the child
        // another value in that document, which is no edit of the two
        // documents. Thus judge the `discriminator` edit together with the
        // membership edit of each such child. The child keeps its own
        // entry and its own verdict. A group with no verdict changes nothing.
        const names = keyedChildren(edit);
        const children = names.size
          ? pending.filter((other) => other.keyword === 'schemas' && !other.renamed && names.has(other.key))
          : [];
        if (children.length) {
          const together = verdicts([edit, ...children], true);
          if (together[0] || together[1]) [first, last] = together;
        }
        // The edits of a move that stays at its declaration are one change.
        // One of them alone can look like a break: a new union alone, with
        // no keyword of the old declaration beside it, refuses each old
        // value. Thus such an edit is no break when the move together is
        // additive in the two documents. A move with no verdict together
        // changes nothing here: its edits keep their own verdicts.
        const move = atDeclaration.get(edit);
        if (move && (first === 'breaking' || last === 'breaking')) {
          const together = verdicts(move, true);
          if (together.includes('additive') && !together.includes('breaking')) [first, last] = together;
        }
        if (first || last)
          classification =
            change.classification === 'breaking' && (first === 'breaking' || last === 'breaking')
              ? 'breaking'
              : 'additive';
        if (children.length && classification !== 'breaking') keyed.push([edit, children]);
      }
      if (compare && all.length > 1 && classification === 'breaking') {
        // Each of the two documents is compared with the document that
        // gives the edit its value. Bring the declarations that the value
        // refers to: a reference with no target must not turn an additive
        // edit beside it into a break.
        const forward = apply(applied, edit);
        const reverted = revert(residual, edit);
        if (forward === applied || reverted === residual) needed.push(edit);
        applied = forward;
        residual = reverted;
        breaks.push(edit);
      }
      details.push({ ...change, classification, ...location(edit) } as WireChange);
    }
    // A later edit can revert the reference that kept a declaration.
    for (const edit of needed) {
      applied = apply(applied, edit);
      residual = revert(residual, edit);
    }
    // A document with no place for one of the breaks cannot take them.
    // The other document without the other edits has the same state.
    const others = all.filter((edit) => !breaks.includes(edit));
    const [old, next] = apart.map((set) => [breaks, others].map((list) => list.some((edit) => set.has(edit))));
    if (old[0] && !next[1]) applied = others.reduce(applier(true, true, paired), b);
    if (next[0] && !old[1]) residual = others.reduce(applier(false, true, paired), a);
    // An edit that is no break can have the reference that keeps the
    // declaration of a break in a document. The break then takes that edit
    // with it: the two go into the document together. The other document
    // still has that edit among its remaining edits, so the check below
    // reads it there.
    for (const edit of needed) {
      const free = (site: Source, step: typeof apply, reverse: boolean) => {
        if (step(site, edit) !== site) return site;
        const held = holders(site, edit, reverse, others).reduce(step, site);
        const next = step(held, edit);
        return next === held ? site : next;
      };
      applied = free(applied, apply, false);
      residual = free(residual, revert, true);
    }
    // A break can bring such a child through a reference, into the document
    // that does not have the child. The key then goes with the child.
    // Without the key, the child has another value there than in the
    // document that the check below compares it with.
    const holds = (site: Source, name: string) => !!new Source(site.document).at('components', 'schemas', name);
    for (const [edit, children] of keyed) {
      if (children.some(({ key }) => holds(applied, key) && !holds(a, key))) applied = apply(applied, edit);
      if (children.some(({ key }) => holds(residual, key) && !holds(b, key))) residual = revert(residual, edit);
    }
    // Revert identified breaks together, and apply them together. If the
    // remaining edits still break this site in one of the two
    // surroundings, keep every candidate visible so no single approval can
    // suppress a second, interacting change. The skipped rewrites are part
    // of the remaining edits. Two of them can break the site together
    // while an unchanged branch, or an identified break, hides each one
    // alone. Then list the skipped edits too.
    const incomplete =
      compare &&
      change.classification === 'breaking' &&
      all.length > 1 &&
      (compare(a, residual) === 'breaking' || compare(applied, b) === 'breaking');
    if (all.length) {
      const candidates =
        !incomplete && details.some((detail) => detail.classification === change.classification)
          ? details
          : (incomplete ? all : pending).map((edit) => ({ ...change, ...location(edit) }));
      // Multiple paths through this site can reach the exact same added
      // or removed keyword. Deduplicate only after comparing every path.
      const distinct = new Map<string, WireChange>();
      for (const detail of candidates) {
        const key = JSON.stringify([detail.classification, detail.keyword, detail.oldPointer, detail.newPointer]);
        distinct.set(key, detail);
      }
      return [...distinct.values()];
    }
  }
  return [{ ...change, ...pointers(keyword, before, after) }];
}

function body(side: BodySite, readContent?: WireSpec['readContent']): Compare {
  return (a, b) => {
    const before = a.at('required')?.value === true;
    const after = b.at('required')?.value === true;
    if (clientWrites(side) ? !before && after : before && !after) return 'breaking';
    // Re-read form encodings from the isolated document so an optional
    // multipart header can widen even while a sibling field tightens.
    const verdict = contentVerdict(
      a.document,
      a.at('content')?.value,
      b.document,
      b.at('content')?.value,
      side,
      readContent?.(a.document, a.value),
      readContent?.(b.document, b.value),
    );
    return verdict ?? (before !== after ? 'additive' : undefined);
  };
}

function parameter(side: BodySite): Compare {
  return (a, b) => parameterVerdict(a.document, a.value, b.document, b.value, side);
}

function parameterAt(site: Endpoint, key: string) {
  if (key.startsWith('path:#') && 'path' in site.node) {
    const slots = Array.from(site.node.path.matchAll(/\{([^{}]+)\}/g), (match) => match[1]);
    key = 'path:' + slots[Number(key.slice(6)) - 1];
  }
  return site.parameters.get(key);
}

function effective(site: Endpoint, status: string) {
  return (
    responseAt(site.method, status) ?? responseAt(site.method, status[0] + 'XX') ?? responseAt(site.method, 'default')
  );
}

// A path item can have many operations, so its documentation entries have
// no operation. Keep one operation of the path item beside each such
// change, and not in the report, to find the path item in each document.
const pathItems = new WeakMap<WireChange, string>();

/** Make the documentation verdict of a path item. `operation` is one
 * operation of the path item in the new document. */
export function pathItemChange(operation: string): WireChange {
  const change: WireChange = { kind: 'documentation-changed', classification: 'documentation' };
  pathItems.set(change, operation);
  return change;
}

/** List the parameters of the path item of a site by their keys
 * (`pathItemParameterKeys`), each behind its reference. The verdict of
 * the path item pairs the parameters with the same keys. */
function pathLevel(site: Endpoint) {
  const list = site.item.at('parameters');
  const declared = Array.isArray(list?.value) ? list.entries().map(([, entry]) => entry.resolve()) : [];
  const keys = pathItemParameterKeys(
    declared.map((param) => param.value),
    'path' in site.node ? site.node.path : undefined,
  );
  return new Map(keys.map((key, i) => [key, declared[i]]));
}

/** Give one entry to one documentation edit of a path item. The walk of a
 * path item goes behind its references, and the document has the edits of
 * each component. Two path items can use one component. Thus keep the
 * first entry with no operation for one keyword and one pair of pointers.
 * The walk of a webhook operation reads the parameters of its path item
 * also. Thus remove the copy that an operation has of an entry that only
 * a path item gives. */
export function withoutCopies(entries: WireChange[]) {
  const id = ({ keyword, oldPointer, newPointer }: WireChange) => JSON.stringify([keyword, oldPointer, newPointer]);
  const text = (entry: WireChange) => entry.kind === 'documentation-changed';
  const listed = new Set<string>();
  const ofPathItems = new Set<string>();
  const first = entries.filter((entry) => {
    if (!text(entry) || entry.operation) return true;
    if (listed.has(id(entry))) return false;
    listed.add(id(entry));
    if (pathItems.has(entry)) ofPathItems.add(id(entry));
    return true;
  });
  return first.filter((entry) => !text(entry) || !entry.operation || !ofPathItems.has(id(entry)));
}

function index(input: WireSpec) {
  const root = new Source(input.doc);
  const sites = new Map([...endpoints(input.spec, root).values()].map((entry) => [entry.node, entry]));
  return { root, sites };
}

/** Use the endpoint pairs selected by the HTTP comparison. The SDK index
 * supplies the exact source locations, including inherited declarations.
 * `documented` tells if the comparison of the two documents gave a change. */
export function wireDetails(
  before: WireSpec,
  after: WireSpec,
  oldOps: Map<string, Site>,
  newOps: Map<string, Site>,
  documented = false,
) {
  const old = index(before);
  const next = index(after);
  const pairs = new Map<string, { a?: Endpoint; b?: Endpoint }>();
  for (const key of new Set([...oldOps.keys(), ...newOps.keys()])) {
    const left = oldOps.get(key);
    const right = newOps.get(key);
    const a = left && old.sites.get(left.node);
    const b = right && next.sites.get(right.node);
    const operation = right?.operation ?? left!.operation;
    pairs.set(operation, { a, b });
  }
  // Name the entries of the document, when the report has them. An
  // operation does not list one of them again (see `edits`).
  let named: ReadonlySet<string> | undefined;
  const ofDocument = () =>
    (named ??= new Set(documented ? edits(old.root, next.root, true, false).map(entryName) : []));
  return (change: WireChange): WireChange[] => {
    if ('schemeName' in change) {
      const at = (root: Source) => root.at('components', 'securitySchemes', change.schemeName)?.resolve();
      const left = at(old.root);
      const right = at(next.root);
      // One rule must not approve a changed scheme for every consumer.
      const details: WireChange[] = [];
      for (const { operation, node, spec } of newOps.values()) {
        const uses = (node.security ?? spec.security ?? []).flat().filter((s) => s.schemeName === change.schemeName);
        if (!uses.length) continue;
        if (left?.at('type')?.value === 'oauth2' && right?.at('type')?.value === 'oauth2') {
          const scopes = new Set(uses.flatMap((use) => use.scopes));
          const scheme = (site: Source) => ({
            kind: 'oauth2' as const,
            schemeName: change.schemeName,
            flows: object(site.at('flows')?.value),
          });
          const compare = (a: Source, b: Source) =>
            compatibleCredentials(scheme(a), scheme(b), scopes) ? 'additive' : 'breaking';
          const entry = { ...change, operation, classification: compare(left, right) } as WireChange;
          details.push(...split(entry, 'flows', left, right, compare));
        } else {
          const fields = left && right ? edits(left, right, false, false) : [];
          const locations = fields.length ? fields.map(location) : [pointers('securitySchemes', left, right)];
          details.push(...locations.map((location) => ({ ...change, operation, ...location })));
        }
      }
      return details.length ? details : split(change, 'securitySchemes', left, right);
    }
    // The walk of a path item starts where the document declares the path
    // item. It reaches a component through its references, as the walk of
    // an operation does, and does not list an entry of the document again.
    // Each of its entries is an entry of a path item for `withoutCopies`.
    const site = pathItems.get(change);
    if (site !== undefined) {
      const { a, b } = pairs.get(site) ?? {};
      const parameters: Named | undefined = a && b && [pathLevel(a), pathLevel(b)];
      const entries = split(change, 'documentation', a?.site, b?.site, undefined, undefined, ofDocument(), parameters);
      for (const entry of entries) pathItems.set(entry, site);
      return entries;
    }
    if (!change.operation) return split(change, 'documentation', old.root, next.root);
    const { a, b } = pairs.get(change.operation) ?? {};
    if (!a || !b) return split(change, 'operation', a?.method, b?.method);
    const inbound = !('path' in a.node);
    const request = inbound ? 'payload' : 'request';
    const response = inbound ? 'reply' : 'response';
    if ('status' in change) {
      const left = effective(a, change.status);
      const right = effective(b, change.status);
      if (change.header !== undefined)
        return split(
          change,
          'headers',
          headerAt(left, change.header),
          headerAt(right, change.header),
          parameter(response),
        );
      if (change.kind === 'response-body-changed') return split(change, 'content', left, right, body(response));
      return split(change, 'responses', left, right);
    }
    if (change.kind === 'parameter-changed' && change.parameter) {
      return split(
        change,
        'parameters',
        parameterAt(a, change.parameter),
        parameterAt(b, change.parameter),
        parameter(request),
      );
    }
    if (change.kind === 'request-body-changed') {
      return split(
        change,
        'requestBody',
        a.method.at('requestBody')?.resolve(),
        b.method.at('requestBody')?.resolve(),
        body(request, before.readContent),
      );
    }
    if (change.kind === 'security-changed') {
      return split(
        change,
        'security',
        a.method.at('security') ?? old.root.at('security'),
        b.method.at('security') ?? next.root.at('security'),
      );
    }
    if (change.kind === 'documentation-changed') {
      const sites: [Endpoint, Endpoint] | undefined = inbound ? [a, b] : undefined;
      return split(change, 'documentation', a.method, b.method, undefined, sites, ofDocument());
    }
    if ('url' in change || change.kind === 'base-url-changed') {
      locateServer(change, servers(old.root, a), servers(next.root, b));
      if (change.kind === 'server-modified') {
        return change.variableChanges.map((part) => {
          const { oldPointer, newPointer } = part;
          const keyword =
            part.kind === 'variable-default-changed'
              ? 'default'
              : part.kind.startsWith('variable-enum-')
                ? 'enum'
                : 'variables';
          return {
            ...change,
            oldPointer,
            newPointer,
            keyword,
            classification: part.classification,
            variableChanges: [part],
          };
        });
      }
      return [{ ...change, keyword: 'servers' }];
    }
    return split(change, 'operation', a.method, b.method);
  };
}
