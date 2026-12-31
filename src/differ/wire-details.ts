import { isDeepStrictEqual as equal } from 'node:util';
import type { Operation, Webhook } from '../ir/types.js';
import { NAMED_SCHEMA_MAPS, SCHEMA_KEYWORDS, SCHEMA_LIST_KEYWORDS as lists } from '../utils/schema-shape.js';
import { compatibleCredentials } from './auth.js';
import { endpoints, headerAt, responseAt, type Endpoint } from './endpoint-pointers.js';
import { unpairedParts } from './form-encoding.js';
import { Source } from './schema-pointers.js';
import { server as locateServer, servers } from './source-pointers.js';
import { contentVerdict, pairedMediaTypes, parameterVerdict, type Verdict } from './wire-content.js';
import {
  DECLARATION_MAPS as maps,
  NESTED_DECLARATIONS as nested,
  hasDefaultEntries,
  isAnnotation,
  namesDeclaration,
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

// Tuple slots are positional. For unions, match unchanged variants and
// recognizable declarations before pairing remaining edits in order.
// This keeps a prepended variant from displacing a referenced schema.
function retainedMembers(left: Source, right: Source, positional: boolean) {
  const before = left.entries().map(([, source]) => source);
  const after = right.entries().map(([, source]) => source);
  const oldSlots = new Set(before.keys());
  const newSlots = new Set(after.keys());
  const pairs: [number, number][] = [];
  function pair(matches: (a: Source, b: Source) => boolean) {
    for (const i of oldSlots) {
      for (const j of newSlots) {
        if (!matches(before[i], after[j])) continue;
        pairs.push([i, j]);
        oldSlots.delete(i);
        newSlots.delete(j);
        break;
      }
    }
  }
  if (!positional) {
    pair((a, b) => equal(a.value, b.value));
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
  }
  pair(() => true);
  return pairs;
}

const compositions = ['oneOf', 'anyOf', 'allOf'];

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

/** Walk paired declarations, following bundled references. A shared or
 * recursive component contributes each edit only once per HTTP site.
 * Keys in a property map are names, even when named "description". */
function edits(
  before: Source,
  after: Source,
  documentation: boolean,
  bodyOnly: boolean,
  inbound?: [Endpoint, Endpoint],
) {
  const found: Edit[] = [];
  const seen = new Set<string>();
  const absentBefore = new Source(before.document, undefined, {});
  const absentAfter = new Source(after.document, undefined, {});
  const dispatched = new Set<string>();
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
        if (leftTarget) visit(leftTarget, other, undefined, response);
        else if (rightTarget) visit(other, rightTarget, undefined, response);
        wrapper = key;
        reference = undefined;
        break;
      }
    }
    if (!wrapper && (leftTarget || rightTarget)) {
      // On inlining, match each sibling with its inline counterpart
      // here and leave the remaining keys to the referenced declaration.
      const skipped = reference ? new Set([...(excluded ?? []), ...reference.entries().map(([key]) => key)]) : excluded;
      visit(leftTarget || a, rightTarget || b, undefined, response, skipped);
    }
    const keys = new Set([...a.entries(), ...b.entries()].map(([key]) => key));
    let unpaired: Set<string> | undefined;
    for (const key of keys) {
      if (excluded?.has(key) || (reference && !reference.at(key))) continue;
      if (bodyOnly && a === before && key !== 'content' && key !== 'required') continue;
      if (map && !namesDeclaration(map, key)) continue;
      if (!map && key === '$ref') continue;
      if (!documentation && key === wrapper) {
        found.push({ a, b, key, keyword: key, wrapsReference: true });
        continue;
      }
      let left = a.at(key);
      let right = b.at(key);
      if (documentation && inbound && a === before && key === 'parameters') continue;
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
        if (
          !documentation &&
          !map &&
          key !== 'allOf' &&
          lists.has(key) &&
          left.entries().length !== right.entries().length
        ) {
          const retained = retainedMembers(left, right, key === 'prefixItems');
          for (const [i, j] of retained) {
            visit(left.at(i)!, right.at(j)!, undefined, response);
            children(left.at(i)!, right.at(j)!);
          }
          // Revert membership last so nested edits still use their own indices.
          found.push({ a, b, key, keyword: key, retained });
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
        found.push({ a, b, key, keyword: map ?? key });
      }
    }
  }
  visit(before, after);
  if (documentation && inbound) {
    // Pair inherited and reordered parameters just as the wire verdict does.
    for (const [name, param] of inbound[0].parameters) {
      const next = inbound[1].parameters.get(name);
      if (next) visit(param, next, undefined, true);
    }
  }
  return found;
}

const tokens = (source: Source) =>
  source.pointer
    .split('/')
    .slice(1)
    .map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'));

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
  if (renamed) delete node[reverse ? renamed : key];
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
  } else if (!wrapsReference && keyword !== 'schemas' && referenced(site, parent.at(key))) {
    // A new variant can point into a declaration that another edit adds.
    // Keep a declaration that a reference of this site still needs. Its
    // removal would leave that reference with no target, and the missing
    // target would make an additive edit look like a break. A dispatched
    // child is not such a declaration: its removal is the membership edit.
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
function equivalentRewrites(a: Source, b: Source, all: Edit[], compare: Compare) {
  const apply = (group: Edit[]) => group.reduce((site, edit) => withEdit(site, edit), a);
  const revert = (group: Edit[]) => group.reduce((site, edit) => withEdit(site, edit, true), b);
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
        if (compare(a, apply(rewrite)) || compare(revert(rewrite), b)) continue;
        // Keep the site verdict authoritative. The other edits must give
        // that verdict without the rewrite.
        if (compare(a, apply(rest)) !== whole || compare(revert(rest), b) !== whole) continue;
        for (const edit of rewrite) unchanged.add(edit);
        break;
      }
    }
  }
  return unchanged;
}

/** Keep the site verdict authoritative. For multiple edits check each
 * against both surroundings: one can, for example, tighten a request
 * field while another widens its sibling. Never downgrade a site break
 * merely because a combination of edits resists isolation. */
function split(
  change: WireChange,
  keyword: string,
  a?: Source,
  b?: Source,
  compare?: Compare,
  inbound?: [Endpoint, Endpoint],
): WireChange[] {
  if (a && b && (compare || change.classification === 'documentation')) {
    const all = edits(
      a,
      b,
      change.classification === 'documentation',
      change.kind === 'request-body-changed' || change.kind === 'response-body-changed',
      inbound,
    );
    const unchanged = compare && all.length > 2 ? equivalentRewrites(a, b, all, compare) : undefined;
    // One edit beside a rewrite is the complete change. It takes the
    // site verdict without isolation, as the only edit of a site does.
    const pending = all.filter((edit) => !unchanged?.has(edit));
    const details: WireChange[] = [];
    const needed: Edit[] = [];
    let applied = a;
    let residual = b;
    for (const edit of pending) {
      let classification = change.classification;
      if (compare && pending.length > 1) {
        // Judge the edit alone in each document. When no document can judge
        // a dispatched child that way, remove the child as a group does.
        const verdicts = (alone: boolean) => [
          compare(a, withEdit(a, edit, false, false, alone)),
          compare(withEdit(b, edit, true, false, alone), b),
        ];
        let [first, last] = verdicts(true);
        if (!first && !last && edit.keyword === 'schemas') [first, last] = verdicts(false);
        if (!first && !last) continue;
        if (first || last)
          classification =
            change.classification === 'breaking' && (first === 'breaking' || last === 'breaking')
              ? 'breaking'
              : 'additive';
      }
      if (compare && all.length > 1 && classification === 'breaking') {
        // Each of the two documents is compared with the document that
        // gives the edit its value. Bring the declarations that the value
        // refers to: a reference with no target must not turn an additive
        // edit beside it into a break.
        const forward = withEdit(applied, edit, false, true);
        const reverted = withEdit(residual, edit, true, true);
        if (forward === applied || reverted === residual) needed.push(edit);
        applied = forward;
        residual = reverted;
      }
      details.push({ ...change, classification, ...location(edit) } as WireChange);
    }
    // A later edit can revert the reference that kept a declaration.
    for (const edit of needed) {
      applied = withEdit(applied, edit, false, true);
      residual = withEdit(residual, edit, true, true);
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
  return [{ ...change, ...pointers(keyword, a, b) }];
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

function index(input: WireSpec) {
  const root = new Source(input.doc);
  const sites = new Map([...endpoints(input.spec, root).values()].map((entry) => [entry.node, entry]));
  return { root, sites };
}

/** Use the endpoint pairs selected by the HTTP comparison. The SDK index
 * supplies the exact source locations, including inherited declarations. */
export function wireDetails(before: WireSpec, after: WireSpec, oldOps: Map<string, Site>, newOps: Map<string, Site>) {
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
    if (change.kind === 'documentation-changed')
      return split(change, 'documentation', a.method, b.method, undefined, inbound ? [a, b] : undefined);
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
