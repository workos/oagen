import type { ApiSurface, LanguageHints, OverlayLookup, Violation } from './types.js';
import type { ApiSpec } from '../ir/types.js';
import type { OperationResolution } from '../ir/operation-hints.js';
import {
  specDerivedNames,
  specDerivedFieldPaths,
  specDerivedMethodPaths,
  memberKeysByClass,
  normalizeMemberName,
} from './spec-filter.js';

/**
 * The new document as a whole, for a check whose `newSpec` holds only the
 * part of the document that a run writes. With it, the message of a stale
 * symbol says why the symbol is stale:
 *
 * - The document does not have the symbol: `is no longer defined in the
 *   OpenAPI spec`.
 * - The document has the symbol, and `newSpec` does not: the symbol left the
 *   SDK, and it did not leave the spec. The message says so, with the cause
 *   (see `publicClient`).
 */
export interface StalenessDocument {
  /** The new spec as `generate` reads it without `--public-client`. */
  spec: ApiSpec;
  /**
   * The settings that resolve the operations of `spec`: the `operationHints`
   * of the config, and not the hints that a surface narrowed.
   */
  resolution?: OperationResolution;
  /**
   * `newSpec` comes from the public-client surface of `spec`. A symbol that
   * `spec` has and `newSpec` does not have is then not on that surface: a
   * class, a method, a type or a field.
   *
   * Without it, `newSpec` holds each operation of `spec`, and only a model
   * or an enum can be absent: a type that no operation reads. The check then
   * asks `spec` for its models, their fields and its enums only.
   */
  publicClient?: boolean;
}

/** Why a stale symbol is not in the new spec. */
interface StaleCause {
  /** The `candidate` of the violation. */
  candidate: string;
  /** The text of the message after the symbol. */
  state: string;
}

const LEFT_THE_SPEC: StaleCause = {
  candidate: '(removed from spec)',
  state: 'is no longer defined in the OpenAPI spec',
};
const LEFT_THE_PUBLIC_CLIENT_SURFACE: StaleCause = {
  candidate: '(not on the public-client surface)',
  state: 'is in the OpenAPI spec, but it is not on the public-client surface',
};
const LOST_ITS_READERS: StaleCause = {
  candidate: '(no operation reads it)',
  state: 'is in the OpenAPI spec, but no operation reads it',
};

/**
 * The symbols that a document has, as the three sets that the check reads
 * from a spec, and the cause for a symbol that is in one of them.
 */
function documentSymbols(
  document: StalenessDocument,
  hints: LanguageHints,
  overlay: Pick<OverlayLookup, 'methodByOperation'> | undefined,
) {
  // A run without `publicClient` keeps each operation of the document. The
  // service classes and the methods of the document are thus in `newSpec`,
  // and the document is asked for its types only.
  const spec = document.publicClient ? document.spec : { ...document.spec, services: [] };
  return {
    names: specDerivedNames(spec, hints, document.resolution),
    fieldPaths: specDerivedFieldPaths(spec, hints),
    members: memberKeysByClass(specDerivedMethodPaths(spec, document.resolution, overlay)),
    cause: document.publicClient ? LEFT_THE_PUBLIC_CLIENT_SURFACE : LOST_ITS_READERS,
  };
}

/**
 * Detect symbols that exist in the live SDK surface but are no longer defined
 * in the current OpenAPI spec. These are "stale" — they compile and run but
 * represent dead code from a previous spec version.
 *
 * Requires both the old and new spec so we can distinguish hand-written SDK
 * symbols (never in any spec) from genuinely removed spec symbols.
 *
 * Both specs are read as `generate` writes them, under the `resolution`'s
 * `mountRules`, `operationHints` and `operationNaming` (see
 * `specDerivedNames` and `specDerivedMethodPaths`): a service class is the
 * mount target, so under `mountRules: { Pets: 'Animals' }` a live `Animals`
 * class is stale once the new spec drops the `Pets` tag, and a method is stale
 * when the old spec's resolution names it on its class — by the resolved name,
 * a split wrapper's name or the IR's operation name, matched with underscores
 * stripped and case folded — and the new spec's does not: a live
 * `Animals.listAll` under `operationHints: { 'GET /pets': { name: 'list_all' } }`
 * once the new spec drops `GET /pets`, whether or not another service still
 * mounts on `Animals`. A class the new spec no longer names is reported once,
 * at the class level, not again per method. With the `overlay` `generate
 * --api-surface` writes with, a baseline method it maps to an operation
 * (`.oagen-manifest.json`: `GET /pets` → `Animals.fetchAll`) is keyed under
 * that name too, so it is stale once the new spec drops the route (see
 * `specDerivedMethodPaths`).
 *
 * `newSpec` can hold less than the new document: the types that a
 * public-client SDK holds (`compatScopeSpec`). A symbol is then stale when
 * the SDK lost it, and the document can still have it. Give the document as
 * `document`, and each message says which of the two cases it is (see
 * `StalenessDocument`). Without `document`, each message says that the
 * symbol is no longer defined in the spec, as before. `document` changes the
 * `message` and the `candidate` of a violation only, and not the list of the
 * stale symbols.
 */
export function detectStaleSymbols(
  liveSurface: ApiSurface,
  oldSpec: ApiSpec,
  newSpec: ApiSpec,
  hints: LanguageHints,
  resolution?: OperationResolution,
  overlay?: Pick<OverlayLookup, 'methodByOperation'>,
  document?: StalenessDocument,
): Violation[] {
  const violations: Violation[] = [];
  const inDocument = document ? documentSymbols(document, hints, overlay) : undefined;
  // One function writes each violation, so each kind of symbol gets its
  // cause in the same way.
  const report = (symbolPath: string, baseline: string, subject: string, stillInDocument: boolean): void => {
    const cause = stillInDocument && inDocument ? inDocument.cause : LEFT_THE_SPEC;
    violations.push({
      category: 'staleness',
      severity: 'warning',
      symbolPath,
      baseline,
      candidate: cause.candidate,
      message: `${subject} ${cause.state}`,
    });
  };

  // Step 1-3: Name-set difference for top-level symbols
  const oldNames = specDerivedNames(oldSpec, hints, resolution);
  const newNames = specDerivedNames(newSpec, hints, resolution);

  const removedNames = new Set<string>();
  for (const name of oldNames) {
    if (!newNames.has(name)) removedNames.add(name);
  }

  for (const name of removedNames) {
    const stillInDocument = inDocument?.names.has(name) ?? false;
    if (liveSurface.classes[name]) report(name, name, `Class "${name}"`, stillInDocument);
    if (liveSurface.interfaces[name]) report(name, name, `Interface "${name}"`, stillInDocument);
    if (liveSurface.typeAliases[name]) report(name, name, `Type alias "${name}"`, stillInDocument);
    if (liveSurface.enums[name]) report(name, name, `Enum "${name}"`, stillInDocument);
  }

  // Step 4-6: Field-level staleness for models that still exist in new spec
  const oldFieldPaths = specDerivedFieldPaths(oldSpec, hints);
  const newFieldPaths = specDerivedFieldPaths(newSpec, hints);

  for (const fieldPath of oldFieldPaths) {
    if (newFieldPaths.has(fieldPath)) continue;

    const [modelName, fieldName] = fieldPath.split('.');
    // Only flag field-level staleness for models that still exist in the new spec
    // (fully removed models are already caught above)
    if (removedNames.has(modelName)) continue;

    const iface = liveSurface.interfaces[modelName];
    if (iface?.fields[fieldName]) {
      report(fieldPath, fieldName, `Field "${fieldPath}"`, inDocument?.fieldPaths.has(fieldPath) ?? false);
    }
  }

  // Step 7: Method-level staleness on classes that still exist in the new
  // spec: a live method the old spec's resolution named on its class, by any
  // of its keys, and the new spec's resolution does not. Read per class, not
  // from the differ's `operation-removed` changes: those are keyed by the
  // IR's service and operation names, and a removed service yields none at
  // all, so the methods of a service merged onto a surviving mount target
  // were never found.
  const oldMembers = memberKeysByClass(specDerivedMethodPaths(oldSpec, resolution, overlay));
  const newMembers = memberKeysByClass(specDerivedMethodPaths(newSpec, resolution, overlay));

  for (const [className, members] of oldMembers) {
    // A class the new spec no longer names is reported above, once.
    if (removedNames.has(className)) continue;
    const cls = liveSurface.classes[className];
    if (!cls) continue;
    const surviving = newMembers.get(className);
    for (const methodName of Object.keys(cls.methods)) {
      const key = normalizeMemberName(methodName);
      if (!members.has(key) || surviving?.has(key)) continue;
      report(
        `${className}.${methodName}`,
        methodName,
        `Method "${className}.${methodName}"`,
        inDocument?.members.get(className)?.has(key) ?? false,
      );
    }
  }

  return violations;
}
