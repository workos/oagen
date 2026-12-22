import type { ApiSpec, Callback, Enum, SecurityRequirementSet } from '../ir/types.js';
import { callbackContext } from '../ir/types.js';
import type {
  BehaviorChange,
  CallbackModified,
  CallbackSite,
  Change,
  DeprecatedChanged,
  DeprecatedNode,
  DiffConfig,
  DiffReport,
  DiffReportWithApprovals,
  DocumentSecurityChanged,
  EnumModified,
  EnumRemoved,
  EnumRenamed,
  EnumValueChange,
  ExtensionsChanged,
  ExtensionsNode,
  SecurityChanged,
  SecurityNode,
  SecuritySchemeChange,
  SecuritySchemeChanged,
  SourcePointers,
} from './types.js';
import { applyDiffApprovals } from './approvals.js';
import { diffAuthSchemes } from './auth.js';
import { ENUM_MODIFIED, WHOLE, classified, listParts, wholeIf } from './breaking-parts.js';
import {
  classifyEnumValueAdded,
  deprecationDetails,
  deprecationFlip,
  descriptionShift,
  extensionsShift,
  type ExtensionsShift,
} from './classify.js';
import { buildDirectionIndex, buildEnumReadIndex, readsClosed, type EnumReadIndex } from './direction.js';
import { diffModels } from './models.js';
import { detectRenames, type Renames } from './renames.js';
import { classifySecurityChange, securityEqual, type DocumentSecurity, type SecuritySide } from './security.js';
import { attachSourcePointers } from './source-pointers.js';
import type { SchemaSources } from '../ir/declared-schema.js';
import { diffServers } from './servers.js';
import { diffServices } from './services.js';
import { documentTypes, type DocumentShapes } from './shapes.js';
import { diffWebhooks } from './webhooks.js';

/**
 * Compare two specs. `options` is the `diff` section of `oagen.config.ts`
 * (#754): with an `allow` list, the report says which breaking changes the
 * entries of the list approve (`DiffReportWithApprovals`, see
 * `applyDiffApprovals`). Without one — no `options`, or `options` without
 * `allow` — the report is the same, key for key, as it was before
 * approvals existed.
 */
export function diffSpecs(oldSpec: ApiSpec, newSpec: ApiSpec): DiffReport;
export function diffSpecs(
  oldSpec: ApiSpec,
  newSpec: ApiSpec,
  options: DiffConfig & { allow: NonNullable<DiffConfig['allow']> },
): DiffReportWithApprovals;
export function diffSpecs(
  oldSpec: ApiSpec,
  newSpec: ApiSpec,
  options: DiffConfig | undefined,
  documents?: { old: SchemaSources; new: SchemaSources },
): DiffReport | DiffReportWithApprovals;
export function diffSpecs(
  oldSpec: ApiSpec,
  newSpec: ApiSpec,
  options?: DiffConfig,
  documents?: { old: SchemaSources; new: SchemaSources },
): DiffReport | DiffReportWithApprovals {
  // Both specs seed the index so a model that was request-facing in either one
  // is still judged as request-facing here.
  const directions = buildDirectionIndex(oldSpec, newSpec);
  // And the baseline seeds where the SDK reads each enum closed, so a value an
  // enum gains is judged by who has to take it in (#762): only a client built
  // for the old spec can receive a value it has never seen.
  const read = buildEnumReadIndex(oldSpec);
  // The documents' default requirements travel along so an operation or
  // webhook is judged by what its requests actually carry, not by whether
  // it declares a list of its own.
  const documentSecurity: DocumentSecurity = { old: oldSpec.security, new: newSpec.security };
  // The documents' named types travel along so two paired bodies compare by
  // shape: a model the parser only renamed is not a retyped media type.
  const shapes: DocumentShapes = { old: documentTypes(oldSpec), new: documentTypes(newSpec) };
  // The models and the enums that only changed their name (#868). Each is
  // one `model-renamed` or `enum-renamed` change.
  const renames = detectRenames(oldSpec, newSpec, shapes);

  const changes: Change[] = [
    // Where the client sends requests comes first: it is the one change that
    // touches every operation.
    ...diffServers(oldSpec, newSpec),
    // Then what every request must carry, by the same reasoning.
    ...diffDocumentSecurity(oldSpec, newSpec),
    // Then what carrying it puts on the wire: the scheme definitions the
    // requirements name (#384).
    ...diffAuthSchemes(oldSpec, newSpec),
    ...diffModels(oldSpec.models, newSpec.models, directions, shapes, renames.models),
    ...diffEnums(oldSpec.enums, newSpec.enums, read, renames.enums),
    // The documents' servers travel along so an operation is judged by where
    // it is actually served from, not by whether it carries an override.
    ...diffServices(
      oldSpec.services,
      newSpec.services,
      { old: oldSpec.servers, new: newSpec.servers },
      documentSecurity,
      shapes,
    ),
    ...diffWebhooks(oldSpec.webhooks ?? [], newSpec.webhooks ?? [], documentSecurity, shapes),
  ];

  if (documents) attachSourcePointers(changes, oldSpec, newSpec, documents);
  const behaviorChanges = collectBehaviorChanges(changes);

  const report: DiffReport = {
    oldVersion: oldSpec.version,
    newVersion: newSpec.version,
    changes,
    behaviorChanges,
    summary: { ...summarize(changes), behaviorChanges: behaviorChanges.length },
  };
  return options === undefined ? report : applyDiffApprovals(report, options);
}

/**
 * The document-level `security` compared between the two documents: one
 * `security-changed` change when the lists differ as sets of alternatives,
 * nothing otherwise. `[]` and an undeclared list both mean no authentication
 * and compare equal. Classified from each side that inherits the default in
 * both documents: the caller's when an operation does, the receiver's when a
 * webhook or a callback does (#382), each paired across the documents as its
 * own change is — breaking if any such side breaks. No other node reads
 * both defaults: `securityShift` compares one that declares its own list on
 * either side, and one only one document has is reported as added or
 * removed. When nothing inherits it in both documents, no request reads
 * both defaults, so the change is additive.
 */
function diffDocumentSecurity(oldSpec: ApiSpec, newSpec: ApiSpec): Change[] {
  const oldSecurity = oldSpec.security ?? [];
  const newSecurity = newSpec.security ?? [];
  if (securityEqual(oldSecurity, newSecurity)) return [];
  // The nodes that declare no `security`, keyed as the diff pairs them across
  // the two documents: an operation by its service and name, a webhook by its
  // method and name, a callback by its owner and its own triple
  // (`callbackContext`), nested ones included.
  const operations = (spec: ApiSpec): Set<string> =>
    new Set(
      spec.services.flatMap((service) =>
        service.operations.filter((op) => op.security === undefined).map((op) => `${service.name}.${op.name}`),
      ),
    );
  const receivers = (spec: ApiSpec): Set<string> => {
    const keys = new Set<string>();
    const callbacks = (node: { callbacks?: Callback[] }, context: string): void => {
      for (const callback of node.callbacks ?? []) {
        const own = callbackContext(context, callback);
        if (callback.security === undefined) keys.add(own);
        callbacks(callback, own);
      }
    };
    for (const webhook of spec.webhooks ?? []) {
      const context = `webhooks.${webhook.name}.${webhook.httpMethod}`;
      if (webhook.security === undefined) keys.add(context);
      callbacks(webhook, context);
    }
    for (const service of spec.services) {
      for (const op of service.operations) callbacks(op, `operations.${service.name}.${op.name}`);
    }
    return keys;
  };
  const inheritsTwice = (oldKeys: Set<string>, newKeys: Set<string>): boolean =>
    [...newKeys].some((key) => oldKeys.has(key));
  const sides: SecuritySide[] = [];
  if (inheritsTwice(operations(oldSpec), operations(newSpec))) sides.push('caller');
  if (inheritsTwice(receivers(oldSpec), receivers(newSpec))) sides.push('receiver');
  const breaking = sides.some((side) => classifySecurityChange(oldSecurity, newSecurity, side) === 'breaking');
  // The change has no smaller part: it breaks as a whole or not at all.
  return [
    classified<DocumentSecurityChanged>({ kind: 'security-changed', oldSecurity, newSecurity }, wholeIf(breaking)),
  ];
}

/**
 * One entry per flag or nested entry in `changes` that a type signature does
 * not show: a parameter or field default changing for callers, every
 * `deprecated` flip, every security change, and every security scheme change.
 * Each change carries
 * `oldDeprecated`/`newDeprecated`, `oldSecurity`/`newSecurity` or the
 * scheme definitions beside its flag, so this is a single pass over
 * `changes` that never looks a node up in the IR; a security entry's own
 * classification is `classifySecurityChange` on the two carried lists, read
 * from the node's side, except for the document's, which is copied from the
 * change (it may have been read from both sides), and a security scheme
 * entry's is copied from its change too (#384).
 */
function collectBehaviorChanges(changes: Change[]): BehaviorChange[] {
  const out: BehaviorChange[] = [];
  const source = ({ oldPointer, newPointer }: SourcePointers) => ({
    ...(oldPointer !== undefined && { oldPointer }),
    ...(newPointer !== undefined && { newPointer }),
  });
  const flipped = (
    node: DeprecatedNode,
    change: SourcePointers & { oldDeprecated?: boolean; newDeprecated?: boolean },
  ): DeprecatedChanged => ({
    kind: 'deprecated-changed',
    ...node,
    ...source(change),
    oldDeprecated: change.oldDeprecated === true,
    newDeprecated: change.newDeprecated === true,
    classification: 'additive',
  });
  // An extensions change, the two sides copied from the change as the flip's are.
  const extended = (node: ExtensionsNode, change: SourcePointers & ExtensionsShift): ExtensionsChanged => ({
    kind: 'extensions-changed',
    ...node,
    ...source(change),
    ...(change.oldExtensions ? { oldExtensions: change.oldExtensions } : {}),
    ...(change.newExtensions ? { newExtensions: change.newExtensions } : {}),
    classification: 'additive',
  });
  const shifted = (
    node: SecurityNode,
    change: SourcePointers & { oldSecurity?: SecurityRequirementSet[]; newSecurity?: SecurityRequirementSet[] },
    classification: 'additive' | 'breaking',
  ): SecurityChanged => ({
    kind: 'security-changed',
    ...node,
    ...source(change),
    oldSecurity: change.oldSecurity ?? [],
    newSecurity: change.newSecurity ?? [],
    classification,
  });
  const shiftedOn = (
    node: SecurityNode,
    change: SourcePointers & { oldSecurity?: SecurityRequirementSet[]; newSecurity?: SecurityRequirementSet[] },
    side: SecuritySide,
  ): SecurityChanged =>
    shifted(node, change, classifySecurityChange(change.oldSecurity ?? [], change.newSecurity ?? [], side));
  // A scheme definition change, each side present when that document
  // declares the scheme; the classification is the change's own.
  const redefined = (change: SecuritySchemeChange): SecuritySchemeChanged => ({
    kind: 'security-scheme-changed',
    ...source(change),
    schemeName: change.schemeName,
    ...(change.kind === 'security-scheme-removed' ? { oldScheme: change.scheme } : {}),
    ...(change.kind === 'security-scheme-modified' ? { oldScheme: change.oldScheme, newScheme: change.newScheme } : {}),
    ...(change.kind === 'security-scheme-added' ? { newScheme: change.scheme } : {}),
    classification: change.classification,
  });

  for (const c of changes) {
    if (c.kind === 'security-changed') {
      out.push(shifted({ node: 'document' }, c, c.classification));
      continue;
    }

    if (
      c.kind === 'security-scheme-added' ||
      c.kind === 'security-scheme-removed' ||
      c.kind === 'security-scheme-modified'
    ) {
      out.push(redefined(c));
      continue;
    }

    if (c.kind === 'model-modified') {
      if (c.deprecatedChanged) out.push(flipped({ node: 'model', modelName: c.name }, c));
      if (c.extensionsChanged) out.push(extended({ node: 'model', modelName: c.name }, c));
      for (const fc of c.fieldChanges) {
        const field: ExtensionsNode = { node: 'field', modelName: c.name, fieldName: fc.fieldName };
        if (fc.kind === 'field-deprecated-changed') out.push(flipped(field, fc));
        else if (fc.kind === 'field-extensions-changed') out.push(extended(field, fc));
        else if (fc.kind === 'field-default-changed' && fc.classification === 'breaking') {
          // As for received parameters, a response-only default is documentation.
          out.push({
            kind: fc.kind,
            ...source(fc),
            modelName: c.name,
            fieldName: fc.fieldName,
            oldDefault: fc.oldDefault ?? null,
            newDefault: fc.newDefault ?? null,
            classification: fc.classification,
          });
        }
      }
      continue;
    }

    if (c.kind === 'enum-modified') {
      if (c.deprecatedChanged) out.push(flipped({ node: 'enum', enumName: c.name }, c));
      if (c.extensionsChanged) out.push(extended({ node: 'enum', enumName: c.name }, c));
      for (const vc of c.valueChanges) {
        if (vc.kind !== 'value-deprecated-changed') continue;
        out.push(flipped({ node: 'enum-value', enumName: c.name, valueName: vc.valueName }, vc));
      }
      continue;
    }

    if (c.kind === 'webhook-modified') {
      // Only the flag is mirrored: a webhook parameter's default is the
      // sender's concern, not an SDK-method behavior (see `diffWebhookParams`).
      if (c.deprecatedChanged) out.push(flipped({ node: 'webhook', name: c.name, httpMethod: c.httpMethod }, c));
      if (c.securityChanged) {
        out.push(shiftedOn({ node: 'webhook', name: c.name, httpMethod: c.httpMethod }, c, 'receiver'));
      }
      for (const pc of c.paramChanges) {
        if (pc.kind !== 'param-deprecated-changed') continue;
        out.push(
          flipped(
            {
              node: 'webhook-parameter',
              name: c.name,
              httpMethod: c.httpMethod,
              paramName: pc.paramName,
              paramLocation: pc.paramLocation ?? 'header',
            },
            pc,
          ),
        );
      }
      continue;
    }

    if (c.kind === 'callback-modified') {
      // Mirrored exactly as a webhook's are, the site carried along (#382).
      const callback = { name: c.name, expression: c.expression, httpMethod: c.httpMethod, ...callbackSiteOf(c) };
      if (c.deprecatedChanged) out.push(flipped({ node: 'callback', ...callback }, c));
      if (c.securityChanged) out.push(shiftedOn({ node: 'callback', ...callback }, c, 'receiver'));
      for (const pc of c.paramChanges) {
        if (pc.kind !== 'param-deprecated-changed') continue;
        out.push(
          flipped(
            {
              node: 'callback-parameter',
              ...callback,
              paramName: pc.paramName,
              paramLocation: pc.paramLocation ?? 'header',
            },
            pc,
          ),
        );
      }
      continue;
    }

    if (c.kind !== 'operation-modified') {
      // No other kind has a flag or an entry to mirror. The assignment
      // fails to compile for a new kind, until `Unmirrored` lists the kind
      // or the code above reads it.
      const unmirrored: Unmirrored = c;
      void unmirrored;
      continue;
    }
    if (c.deprecatedChanged) {
      out.push(flipped({ node: 'operation', serviceName: c.serviceName, operationName: c.operationName }, c));
    }
    if (c.extensionsChanged) {
      out.push(extended({ node: 'operation', serviceName: c.serviceName, operationName: c.operationName }, c));
    }
    // A list envelope's field, which no model carries, named by the
    // operation it belongs to.
    for (const fc of c.envelopeFieldChanges ?? []) {
      const field: ExtensionsNode = {
        node: 'envelope-field',
        serviceName: c.serviceName,
        operationName: c.operationName,
        fieldName: fc.fieldName,
      };
      if (fc.kind === 'field-deprecated-changed') out.push(flipped(field, fc));
      else if (fc.kind === 'field-extensions-changed') out.push(extended(field, fc));
    }
    if (c.securityChanged) {
      out.push(
        shiftedOn({ node: 'operation', serviceName: c.serviceName, operationName: c.operationName }, c, 'caller'),
      );
    }
    for (const pc of c.paramChanges) {
      if (pc.kind === 'param-default-changed' && pc.classification === 'breaking') {
        out.push({
          kind: 'param-default-changed',
          ...source(pc),
          serviceName: c.serviceName,
          operationName: c.operationName,
          paramName: pc.paramName,
          paramLocation: pc.paramLocation ?? 'query',
          oldDefault: pc.oldDefault ?? null,
          newDefault: pc.newDefault ?? null,
          classification: 'breaking',
        });
      } else if (pc.kind === 'param-deprecated-changed') {
        out.push(
          flipped(
            {
              node: 'parameter',
              serviceName: c.serviceName,
              operationName: c.operationName,
              paramName: pc.paramName,
              paramLocation: pc.paramLocation ?? 'query',
            },
            pc,
          ),
        );
      }
    }
    // A response header's flip, with the entry it belongs to carried the way
    // the change carries it (a status code, a fallback key, or neither for a
    // lone 2xx); only the flag is mirrored, as for a parameter.
    for (const hc of c.responseHeaderChanges) {
      if (hc.kind !== 'header-deprecated-changed') continue;
      out.push(
        flipped(
          {
            node: 'response-header',
            serviceName: c.serviceName,
            operationName: c.operationName,
            headerName: hc.headerName,
            ...(hc.statusCode !== undefined ? { statusCode: hc.statusCode } : {}),
            ...(hc.fallback !== undefined ? { fallback: hc.fallback } : {}),
          },
          hc,
        ),
      );
    }
  }
  return out;
}

/**
 * The changes that `collectBehaviorChanges` mirrors nothing of: a node
 * added, removed or renamed, a server change, and a service whose
 * description changed. They have no `deprecated` flag, no extensions, no
 * security and no parameter or field default. A summary or a description
 * that changed is mirrored nowhere: the text changes no behavior.
 */
type Unmirrored = Extract<
  Change,
  {
    kind:
      | 'model-added'
      | 'model-removed'
      | 'model-renamed'
      | 'enum-added'
      | 'enum-removed'
      | 'enum-renamed'
      | 'service-added'
      | 'service-removed'
      | 'service-modified'
      | 'operation-added'
      | 'operation-removed'
      | 'base-url-changed'
      | 'server-added'
      | 'server-removed'
      | 'server-modified'
      | 'webhook-added'
      | 'webhook-removed'
      | 'callback-added'
      | 'callback-removed';
  }
>;

/** The site a `callback-modified` change carries, as its `behaviorChanges` mirrors carry it: the owner's name, and `parents` when nested. */
function callbackSiteOf(change: CallbackModified): CallbackSite {
  const parents = change.parents ? { parents: change.parents } : {};
  return 'serviceName' in change
    ? { serviceName: change.serviceName, operationName: change.operationName, ...parents }
    : { webhookName: change.webhookName, webhookMethod: change.webhookMethod, ...parents };
}

/**
 * `read` (from `buildEnumReadIndex`, over the old spec) lets a value an enum
 * gains be judged by where the enum is used (#762): breaking where the SDK
 * reads the enum closed to it in the old spec, additive otherwise. Without
 * it every added value is additive, the classification of an enum nothing
 * is known to deliver.
 *
 * `renames` (the `enums` of `detectRenames`) gives the enums that only
 * changed their name (#868). Each is one `enum-renamed` change, as
 * `diffModels` reports a model.
 */
function diffEnums(oldEnums: Enum[], newEnums: Enum[], read?: EnumReadIndex, renames?: Renames['enums']): Change[] {
  const changes: Change[] = [];
  const oldByName = new Map(oldEnums.map((e) => [e.name, e]));
  const newByName = new Map(newEnums.map((e) => [e.name, e]));
  const renamedTo = new Set(renames?.values());

  for (const [name] of newByName) {
    if (!oldByName.has(name) && !renamedTo.has(name)) {
      changes.push({ kind: 'enum-added', name, classification: 'additive' });
    }
  }

  for (const [name] of oldByName) {
    if (newByName.has(name)) continue;
    const newName = renames?.get(name);
    changes.push(
      newName === undefined
        ? classified<EnumRemoved>({ kind: 'enum-removed', name }, WHOLE)
        : classified<EnumRenamed>({ kind: 'enum-renamed', oldName: name, newName }, WHOLE),
    );
  }

  for (const [name, newEnum] of newByName) {
    const oldEnum = oldByName.get(name);
    if (!oldEnum) continue;

    const valueChanges = diffEnumValues(oldEnum, newEnum, read);
    // A flipped flag alone is a change: the values are unchanged, but a
    // changelog has to say it.
    const deprecation = deprecationFlip(oldEnum, newEnum);
    // So is a change to the enum's own extensions (`extensionsShift`).
    const extensions = extensionsShift(oldEnum, newEnum);
    // And to the enum's own description (`descriptionShift`).
    const description = descriptionShift(oldEnum, newEnum);
    if (valueChanges.length > 0 || deprecation || extensions || description) {
      // The enum breaks exactly when a value change does: each one that
      // breaks is a part, and the classification is read from the parts.
      changes.push(
        classified<EnumModified>(
          {
            kind: 'enum-modified',
            name,
            valueChanges,
            deprecatedChanged: deprecation !== undefined,
            ...deprecation,
            ...(extensions ? { extensionsChanged: true, ...extensions } : {}),
            ...(description ? { descriptionChanged: true, ...description } : {}),
          },
          listParts(ENUM_MODIFIED, 'valueChanges', valueChanges),
        ),
      );
    }
  }

  return changes;
}

function diffEnumValues(oldEnum: Enum, newEnum: Enum, read?: EnumReadIndex): EnumValueChange[] {
  const changes: EnumValueChange[] = [];
  const oldByName = new Map(oldEnum.values.map((v) => [v.name, v]));
  const newByName = new Map(newEnum.values.map((v) => [v.name, v]));

  // The names the SDK reads closed, read once for the enum. Two values can
  // share one name (`2` beside `'2'`), and an entry stands for each of them,
  // so a name is closed when any value under it is, whichever the document
  // lists last.
  const closed = new Set<string>();
  for (const { name, value } of newEnum.values) {
    if (readsClosed(read, newEnum.name, value)) closed.add(name);
  }

  for (const [name] of newByName) {
    if (!oldByName.has(name)) {
      changes.push(classifyEnumValueAdded(name, closed.has(name)));
    }
  }

  for (const [name] of oldByName) {
    if (!newByName.has(name)) {
      changes.push({ kind: 'value-removed', valueName: name, classification: 'breaking' });
    }
  }

  for (const [name, newVal] of newByName) {
    const oldVal = oldByName.get(name);
    if (!oldVal) continue;

    if (oldVal.value !== newVal.value) {
      changes.push({
        kind: 'value-changed',
        valueName: name,
        classification: 'breaking',
        details: `value changed from '${oldVal.value}' to '${newVal.value}'`,
      });
    }

    const deprecation = deprecationFlip(oldVal, newVal);
    if (deprecation) {
      // The value is still accepted and still emitted, so additive either way.
      changes.push({
        kind: 'value-deprecated-changed',
        valueName: name,
        classification: 'additive',
        ...deprecation,
        details: deprecationDetails(deprecation.newDeprecated),
      });
    }

    // The text an emitter writes beside the value: additive, as the value
    // is still accepted and still emitted (`descriptionShift`).
    const description = descriptionShift(oldVal, newVal);
    if (description) {
      changes.push({
        kind: 'value-description-changed',
        valueName: name,
        classification: 'additive',
        ...description,
      });
    }
  }

  return changes;
}

/**
 * The count of `summary` that a change is in, by the last word of its
 * kind. `base-url-changed` and `security-changed` are modifications of the
 * document root, so each change is in exactly one count.
 */
const SUMMARY_COUNT = {
  added: 'added',
  removed: 'removed',
  renamed: 'renamed',
  modified: 'modified',
  changed: 'modified',
} as const;

/** The last word of a kind: `removed` for `security-scheme-removed`. */
type LastWord<K extends string> = K extends `${string}-${infer Rest}` ? LastWord<Rest> : K;

function summarize(changes: Change[]) {
  const counts = { added: 0, removed: 0, renamed: 0, modified: 0 };
  let breaking = 0;
  let additive = 0;

  for (const c of changes) {
    // The type of `word` has the last word of each kind of `Change`. The
    // lookup thus fails to compile for a kind whose last word has no count
    // in `SUMMARY_COUNT`.
    const word = c.kind.slice(c.kind.lastIndexOf('-') + 1) as LastWord<Change['kind']>;
    counts[SUMMARY_COUNT[word]]++;

    if (c.classification === 'breaking') breaking++;
    else additive++;
  }

  // `renamed` is present only when there is a rename, so a report without
  // one has the keys that it had before (#868).
  const { added, removed, renamed, modified } = counts;
  return { added, removed, ...(renamed > 0 ? { renamed } : {}), modified, breaking, additive };
}
