import type { ApiSurface, ApiInterface, ApiMethod, OverlayLookup, LanguageHints } from './types.js';
import type { ClassifiedChange } from './classify.js';
import type { ApiSpec, Model } from '../ir/types.js';
import { pathSegments } from '../ir/operation-hints.js';
import { toSnakeCase, splitWords } from '../utils/naming.js';
import { nodeHints as defaultNodeHints } from './language-hints.js';

export type { MethodOverlay, OverlayLookup } from './types.js';

/** The options of `buildOverlayLookup`. */
export interface OverlayOptions {
  /** Skip the match on the fields: a model gets an SDK type by an operation or by a name only. */
  strictModelMatch?: boolean;
  /** The models and the enums of the spec that the run writes: only those models get an entry. See `buildOverlayLookup`. */
  written?: Pick<ApiSpec, 'models' | 'enums'>;
  /** Names of fields that a match on the fields does not give back to an SDK type. See `buildOverlayLookup`. */
  omittedFields?: readonly string[];
}

export interface ManifestEntry {
  operationId: string;
  sdkResourceProperty: string;
  sdkMethodName: string;
  httpMethod: string;
  path: string;
  pathParams: string[];
  bodyFields: string[];
  queryFields: string[];
}

/**
 * Find the class name that owns a given SDK resource property.
 * E.g. if the surface has a class "Organizations" with property "organizations",
 * and sdkResourceProperty is "organizations", return "Organizations".
 */
function findClassForProperty(
  surface: ApiSurface,
  sdkResourceProperty: string,
  hints: LanguageHints,
): string | undefined {
  for (const [className, cls] of Object.entries(surface.classes)) {
    // Check if the class itself maps to this property (language-specific match)
    if (hints.propertyMatchesClass(sdkResourceProperty, className)) {
      return className;
    }
    // Check properties — resolve to the property's type class, not the parent.
    // This prevents generic parent classes (e.g., Client) from being returned
    // when the actual resource class (e.g., ApiKeys) should be used.
    for (const [propName, prop] of Object.entries(cls.properties)) {
      if (propName === sdkResourceProperty) {
        const propType = (prop as { type?: string }).type;
        if (propType && surface.classes[propType]) {
          return propType;
        }
        // Property type not in surface — skip rather than return the parent
        return undefined;
      }
    }
  }

  // Strategy 3: Word-suffix fallback
  // "adminPortal" → ["admin","portal"]; class "Portal" → ["portal"]
  // ["portal"] is a suffix of ["admin","portal"] → match
  const propWords = splitWords(sdkResourceProperty).map((w) => w.toLowerCase());
  if (propWords.length > 1) {
    for (const [className] of Object.entries(surface.classes)) {
      const classWords = splitWords(className).map((w) => w.toLowerCase());
      if (classWords.length > 0 && classWords.length < propWords.length) {
        const suffix = propWords.slice(propWords.length - classWords.length);
        if (classWords.every((w, i) => w === suffix[i])) {
          return className;
        }
      }
    }
  }

  return undefined;
}

/**
 * Build the overlay: the names that the SDK of `surface` has for the
 * operations of `manifest` and for the models of `spec`.
 *
 * `modelNameByIR` is one to one, in each run. An SDK type goes to one model
 * of `spec` at most, and to the model that fits it best. A model that does
 * not get the type keeps its IR name. Thus an emitter does not write two
 * models below one name. Two steps keep the rule: the match on the fields
 * takes the best pair first (`buildModelNameMap`), and one check reads the
 * names that the match gave (`dropSharedModelNames`).
 *
 * `options.written` holds the models and the enums of `spec` that the run
 * writes, when it does not write each of them. Only a model of `written`
 * gets an entry. Each other model of `spec` still takes part in the match,
 * and an SDK type that it takes goes to no other model. Thus a model that
 * the run does not write keeps its SDK type from a model of `written` with
 * the same name pattern, and from one that does not fit the type better.
 * The check of the names reads the types of `written` only. Thus a model
 * of `written` can have the name of a model that the run does not write.
 * A build with no option writes that second model, and it does not give
 * its name to the first model.
 *
 * `options.omittedFields` holds the names of fields that a run removed from
 * some models of `spec` (the `publicClientOmitFields` of a public-client
 * run). A model that has such a field does not get, by its fields, an SDK
 * type that does not have it. That SDK type is the type of a model without
 * the field: a request body of a public client. With the model that keeps
 * the field below its name, the type gets the field back. The names are
 * compared as the fields are: `client_secret` is `clientSecret`.
 */
export function buildOverlayLookup(
  surface: ApiSurface,
  manifest?: ManifestEntry[],
  spec?: ApiSpec,
  hints?: LanguageHints,
  options?: OverlayOptions,
): OverlayLookup {
  const resolvedHints = hints ?? defaultNodeHints;
  const lookup: OverlayLookup = {
    methodByOperation: new Map(),
    httpKeyByMethod: new Map(),
    interfaceByName: new Map(),
    typeAliasByName: new Map(),
    requiredExports: new Map(),
    modelNameByIR: new Map(),
    fileBySymbol: new Map(),
  };

  // If manifest available, map operationId → HTTP method + path → existing method
  if (manifest) {
    for (const entry of manifest) {
      const key = `${entry.httpMethod.toUpperCase()} ${entry.path}`;
      const className = findClassForProperty(surface, entry.sdkResourceProperty, resolvedHints);
      if (className) {
        let resolvedMethodName = entry.sdkMethodName;
        let methods = surface.classes[className]?.methods[resolvedMethodName];

        // Exact match failed — try prefix match on the resolved class.
        // Handles cases where the generated name is shorter than the existing name
        // (e.g., manifest says "delete" but existing SDK has "deleteApiKey").
        // Only accept when exactly one candidate matches — ambiguous matches are worse than no match.
        if (!methods) {
          const classMethods = surface.classes[className]?.methods ?? {};
          const prefix = resolvedMethodName.toLowerCase();
          const candidates: [string, ApiMethod[]][] = [];
          for (const [name, overloads] of Object.entries(classMethods)) {
            if (name.toLowerCase().startsWith(prefix) && name !== resolvedMethodName) {
              candidates.push([name, overloads]);
            }
          }
          if (candidates.length === 1) {
            methods = candidates[0][1];
            resolvedMethodName = candidates[0][0];
          } else if (candidates.length > 1) {
            // Disambiguate: prefer the candidate whose name is <prefix><pathSegment>
            // derived from the FIRST segment of the operation path. This avoids
            // mismatching when a class combines operations from multiple path groups
            // (e.g., /organizations and /organization_domains both in Organizations).
            // pathSegments reads a custom method apart from the segment it is
            // written on, so `/pets:batchGet` contributes `pets`.
            const firstSegment = pathSegments(entry.path)[0]?.replace(/[{}_-]/g, '') ?? '';
            if (firstSegment) {
              const segLower = firstSegment.toLowerCase();
              // Try the path segment as-is and as singular
              const segSingular = segLower.endsWith('s') ? segLower.slice(0, -1) : segLower;
              const best = candidates.find(([name]) => {
                const lower = name.toLowerCase();
                return lower === prefix + segLower || lower === prefix + segSingular;
              });
              if (best) {
                methods = best[1];
                resolvedMethodName = best[0];
              }
            }

            // HTTP verb disambiguation: when path disambiguation fails, use the
            // HTTP method to prefer method names that match the verb semantics.
            // E.g., GET → list/get, POST → create, PUT → set/update, DELETE → delete/remove.
            if (!methods) {
              const verbMatch = disambiguateByHttpVerb(candidates, entry.httpMethod);
              if (verbMatch) {
                methods = verbMatch[1];
                resolvedMethodName = verbMatch[0];
              }
            }
          }
        }

        // Suffix match: the existing SDK may use a longer controller-prefixed
        // method name that ends with the transformed name.
        // (e.g., manifest says "validate_api_key" but existing SDK has
        // "api_keys_controller_validate_api_key").
        // Only accept when exactly one candidate matches — ambiguous matches are worse than no match.
        if (!methods) {
          const classMethods = surface.classes[className]?.methods ?? {};
          const suffix = resolvedMethodName.toLowerCase();
          const candidates: [string, ApiMethod[]][] = [];
          for (const [name, overloads] of Object.entries(classMethods)) {
            if (name.toLowerCase().endsWith(suffix) && name !== resolvedMethodName) {
              candidates.push([name, overloads]);
            }
          }
          if (candidates.length === 1) {
            methods = candidates[0][1];
            resolvedMethodName = candidates[0][0];
          }
        }

        // Word-part subsequence match: the surface method may have extra words
        // inserted into the manifest method name. For example:
        //   "disableFlag" → "disableFeatureFlag" (["disable","Flag"] ⊂ ["disable","Feature","Flag"])
        //   "getByExternalId" → "getOrganizationByExternalId"
        // Only accept when exactly one candidate matches, or use HTTP verb disambiguation.
        if (!methods) {
          const manifestWords = splitCamelCase(resolvedMethodName);
          if (manifestWords.length >= 2) {
            const classMethods = surface.classes[className]?.methods ?? {};
            const candidates: [string, ApiMethod[]][] = [];
            for (const [name, overloads] of Object.entries(classMethods)) {
              if (name === resolvedMethodName) continue;
              const surfaceWords = splitCamelCase(name);
              if (surfaceWords.length > manifestWords.length && isSubsequence(manifestWords, surfaceWords)) {
                candidates.push([name, overloads]);
              }
            }
            if (candidates.length === 1) {
              methods = candidates[0][1];
              resolvedMethodName = candidates[0][0];
            } else if (candidates.length > 1) {
              const verbMatch = disambiguateByHttpVerb(candidates, entry.httpMethod);
              if (verbMatch) {
                methods = verbMatch[1];
                resolvedMethodName = verbMatch[0];
              }
            }
          }
        }

        // Reverse prefix match: the manifest name may be LONGER than the surface
        // name (e.g., "createResources" → "createResource", "removeRoleByCriteria" → "removeRole").
        // Check if the manifest name starts with a surface name. Only accept unique matches.
        if (!methods) {
          const classMethods = surface.classes[className]?.methods ?? {};
          const manifestLower = resolvedMethodName.toLowerCase();
          const candidates: [string, ApiMethod[]][] = [];
          for (const [name, overloads] of Object.entries(classMethods)) {
            if (name === resolvedMethodName) continue;
            if (manifestLower.startsWith(name.toLowerCase()) && name.length >= 3) {
              candidates.push([name, overloads]);
            }
          }
          if (candidates.length === 1) {
            methods = candidates[0][1];
            resolvedMethodName = candidates[0][0];
          } else if (candidates.length > 1) {
            const verbMatch = disambiguateByHttpVerb(candidates, entry.httpMethod);
            if (verbMatch) {
              methods = verbMatch[1];
              resolvedMethodName = verbMatch[0];
            }
          }
        }

        const method = methods?.[0];
        if (method) {
          lookup.methodByOperation.set(key, {
            className,
            methodName: resolvedMethodName,
            params: method.params,
            returnType: method.returnType,
          });
          lookup.httpKeyByMethod.set(`${className}.${resolvedMethodName}`, key);
        }
      }
    }
  }

  // Map interface and type alias names
  for (const name of Object.keys(surface.interfaces)) {
    lookup.interfaceByName.set(name, name);
  }
  for (const name of Object.keys(surface.typeAliases)) {
    lookup.typeAliasByName.set(name, name);
  }

  // Map barrel exports
  for (const [path, symbols] of Object.entries(surface.exports)) {
    lookup.requiredExports.set(path, new Set(symbols));
  }

  // Populate fileBySymbol from enriched surface
  for (const record of [surface.classes, surface.interfaces, surface.typeAliases, surface.enums] as Record<
    string,
    { sourceFile?: string }
  >[]) {
    for (const [name, item] of Object.entries(record)) {
      if (item.sourceFile) lookup.fileBySymbol.set(name, item.sourceFile);
    }
  }

  // Auto-infer IR model name → SDK interface name mappings
  if (spec) {
    const omittedFields = (options?.omittedFields ?? []).map(normalizeFieldName);
    buildModelNameMap(surface, spec, lookup, resolvedHints, omittedFields, options);
    // The two steps come before the file remap, so that a dropped entry
    // leaves no file behind.
    const written = options?.written;
    if (written) {
      // A model that the run does not write took part in the match, and
      // thus it kept its SDK type. It gets no entry.
      const writtenModels = new Set(written.models.map((m) => m.name));
      for (const name of lookup.modelNameByIR.keys()) {
        if (!writtenModels.has(name)) lookup.modelNameByIR.delete(name);
      }
    }
    dropSharedModelNames(lookup.modelNameByIR, written ?? spec, (model, sdkName) => {
      const sdkType = surface.interfaces[sdkName];
      const sdkFields = sdkType ? sdkInterfaceFieldSignature(sdkType) : new Set<string>();
      return fieldFit(irModelFieldSignature(model), sdkFields, omittedFields);
    });

    // Remap fileBySymbol so IR model names point to the SDK symbol's file
    for (const [irName, sdkName] of lookup.modelNameByIR) {
      const filePath = lookup.fileBySymbol.get(sdkName);
      if (filePath) {
        lookup.fileBySymbol.set(irName, filePath);
      }
    }
  }

  return lookup;
}

// ---------------------------------------------------------------------------
// HTTP verb disambiguation
// ---------------------------------------------------------------------------

/** Map HTTP methods to preferred method name prefixes for disambiguation. */
const HTTP_VERB_PREFIXES: Record<string, string[]> = {
  GET: ['list', 'get', 'fetch', 'retrieve', 'find'],
  POST: ['create', 'add', 'insert', 'send'],
  PUT: ['set', 'update', 'replace', 'put'],
  PATCH: ['update', 'patch', 'modify'],
  DELETE: ['delete', 'remove', 'revoke'],
};

/**
 * Disambiguate multiple method candidates using HTTP verb semantics.
 * Returns the best match or undefined if no unique match is found.
 */
function disambiguateByHttpVerb<T>(candidates: [string, T][], httpMethod: string): [string, T] | undefined {
  const prefixes = HTTP_VERB_PREFIXES[httpMethod.toUpperCase()];
  if (!prefixes) return undefined;

  const verbCandidates = candidates.filter(([name]) => {
    const lower = name.toLowerCase();
    return prefixes.some((p) => lower.startsWith(p));
  });

  if (verbCandidates.length === 1) return verbCandidates[0];
  return undefined;
}

// ---------------------------------------------------------------------------
// Word-part matching helpers
// ---------------------------------------------------------------------------

/** Split a camelCase identifier into its word parts (e.g., "getByExternalId" → ["get","By","External","Id"]). */
function splitCamelCase(name: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 1; i < name.length; i++) {
    if (name[i] >= 'A' && name[i] <= 'Z') {
      parts.push(name.slice(start, i));
      start = i;
    }
  }
  parts.push(name.slice(start));
  return parts;
}

/** Check if `needle` words form a subsequence of `haystack` words (case-insensitive). */
function isSubsequence(needle: string[], haystack: string[]): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (needle[ni].toLowerCase() === haystack[hi].toLowerCase()) ni++;
  }
  return ni === needle.length;
}

// ---------------------------------------------------------------------------
// Automatic model name inference
// ---------------------------------------------------------------------------

/**
 * Normalize a field name to a canonical form for comparison.
 * Handles camelCase → snake_case so "createdAt" and "created_at" match.
 */
function normalizeFieldName(name: string): string {
  return toSnakeCase(name);
}

/** How well the fields of a model fit the fields of an SDK type. */
interface FieldFit {
  /** The Jaccard similarity of the two sets of field names (0–1). */
  score: number;
  /** The number of field names that the two sets share. */
  intersection: number;
  /** The number of field names that one set or the other holds. */
  union: number;
}

/**
 * Compute the Jaccard similarity between two sets of normalized field names.
 * Returns score (0–1), raw intersection count and raw union count.
 */
function jaccardSimilarity(a: Set<string>, b: Set<string>): FieldFit {
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return { score: union === 0 ? 0 : intersection / union, intersection, union };
}

/**
 * The fit of the fields of a model to the fields of an SDK type. The result
 * is `undefined` when the model must not get that type by its fields: the
 * model has a field of `omittedFields` that the SDK type does not have (see
 * `buildOverlayLookup`). Each name is in its normalized form.
 */
function fieldFit(
  irFields: Set<string>,
  sdkFields: Set<string>,
  omittedFields: readonly string[],
): FieldFit | undefined {
  if (omittedFields.some((field) => irFields.has(field) && !sdkFields.has(field))) return undefined;
  return jaccardSimilarity(irFields, sdkFields);
}

/**
 * Compare two fits: the result is negative when `a` is the better fit, and
 * zero when the two scores are equal. The two fractions are compared as
 * integers, so that equal scores are equal here: 2/3 and 4/6.
 */
function compareFit(a: FieldFit, b: FieldFit): number {
  return b.intersection * Math.max(a.union, 1) - a.intersection * Math.max(b.union, 1);
}

/**
 * Build a set of normalized field names from an IR model.
 */
function irModelFieldSignature(model: Model): Set<string> {
  return new Set(model.fields.map((f) => normalizeFieldName(f.name)));
}

/**
 * Build a set of normalized field names from an SDK interface.
 */
function sdkInterfaceFieldSignature(iface: ApiInterface): Set<string> {
  return new Set(Object.keys(iface.fields).map(normalizeFieldName));
}

/**
 * Populate the modelNameByIR map using two strategies:
 *
 * 1. Operation-based matching (high confidence):
 *    When a manifest maps an HTTP operation to an SDK method, extract the
 *    method's return type and parameter types. Match them against the IR
 *    operation's response model and request body model.
 *
 * 2. Field-structure matching (fallback):
 *    For IR models not matched by operations, compare their field names
 *    against all SDK interfaces using Jaccard similarity. A match requires
 *    ≥60% field overlap with ≥3 fields in common. Exact and derived name
 *    matches are reserved for every model first; only then does Jaccard
 *    scoring run over what is still unmatched, so a structural look-alike can
 *    never claim a name its real owner would have matched exactly.
 *
 * Strategy 2 gives an SDK type to one model. The match on the fields takes
 * the pairs of a model and an SDK type in the order of their scores, the
 * best first. Thus an SDK type goes to the model that fits it best, and not
 * to the first model of the document that fits it. Equal scores go to the
 * first model of the document. A model that does not get its best SDK type
 * takes the next SDK type that fits it and that is free. With no such type,
 * it gets no entry.
 *
 * Strategy 1 can give one SDK type to two models: two operations of the SDK
 * can take one type. `dropSharedModelNames` keeps that type with one model.
 * It also drops an entry of each strategy that gives a model the name of a
 * second type of the run: a model, or an enum.
 *
 * `omittedFields` holds the normalized names of `OverlayOptions.omittedFields`.
 */
function buildModelNameMap(
  surface: ApiSurface,
  spec: ApiSpec,
  lookup: OverlayLookup,
  hints: LanguageHints,
  omittedFields: readonly string[],
  options?: OverlayOptions,
): void {
  const mapped = new Set<string>(); // IR model names already mapped
  const usedSdkNames = new Set<string>(); // SDK names already claimed

  // --- Strategy 1: Operation-based matching ---
  if (lookup.methodByOperation.size > 0) {
    for (const service of spec.services) {
      for (const op of service.operations) {
        const httpKey = `${op.httpMethod.toUpperCase()} ${op.path}`;
        const methodOverlay = lookup.methodByOperation.get(httpKey);
        if (!methodOverlay) continue;

        // The response and the body under any nullable wrapper: a `$ref` to
        // a component that admits `null`, like the same object written
        // inline, is `nullable<model>` (#615), and the SDK's return and
        // parameter types name that model all the same.
        const response = op.response.kind === 'nullable' ? op.response.inner : op.response;
        const body = op.requestBody?.kind === 'nullable' ? op.requestBody.inner : op.requestBody;

        // Match response model → SDK return type
        if (response.kind === 'model' && !mapped.has(response.name)) {
          const sdkTypeName = hints.extractReturnTypeName(methodOverlay.returnType);
          if (sdkTypeName && surface.interfaces[sdkTypeName]) {
            lookup.modelNameByIR.set(response.name, sdkTypeName);
            mapped.add(response.name);
            usedSdkNames.add(sdkTypeName);
          }
        }

        // Match request body model → SDK param type
        if (body?.kind === 'model' && !mapped.has(body.name)) {
          for (const param of methodOverlay.params) {
            const sdkTypeName = hints.extractParamTypeName(param.type);
            if (sdkTypeName && surface.interfaces[sdkTypeName]) {
              lookup.modelNameByIR.set(body.name, sdkTypeName);
              mapped.add(body.name);
              usedSdkNames.add(sdkTypeName);
              break;
            }
          }
        }
      }
    }
  }

  // --- Strategy 2: Field-structure matching ---
  // Pre-compute SDK interface field signatures
  const sdkSignatures: { name: string; fields: Set<string>; fieldCount: number }[] = [];
  for (const [name, iface] of Object.entries(surface.interfaces)) {
    if (usedSdkNames.has(name)) continue;
    const fields = sdkInterfaceFieldSignature(iface);
    if (fields.size >= 2) {
      sdkSignatures.push({ name, fields, fieldCount: fields.size });
    }
  }

  const sdkSignatureNames = new Set(sdkSignatures.map((s) => s.name));

  // Strategy 2a: exact name matches, reserved for EVERY candidate before any
  // fuzzier strategy runs. A structurally identical IR model that merely sorts
  // earlier (e.g. a synthetic nested copy of an existing response shape) must
  // not claim an SDK name another IR model owns outright: the owner would lose
  // its mapping, and emitters that honor `fileBySymbol` would redirect the
  // look-alike onto the owner's file. Exact matches also skip Jaccard scoring,
  // which prevents false positives when a superset interface (e.g.,
  // DirectoryUserWithGroups) scores higher than the exact match (DirectoryUser).
  const candidates = spec.models.filter((model) => !mapped.has(model.name) && model.fields.length >= 2);
  for (const model of candidates) {
    if (sdkSignatureNames.has(model.name) && !usedSdkNames.has(model.name)) {
      lookup.modelNameByIR.set(model.name, model.name);
      mapped.add(model.name);
      usedSdkNames.add(model.name);
    }
  }

  // Strategy 2a+: derived model names, again for every remaining candidate
  // before Jaccard gets to claim anything.
  for (const model of candidates) {
    if (mapped.has(model.name)) continue;
    for (const derived of hints.derivedModelNames(model.name)) {
      if (sdkSignatureNames.has(derived) && !usedSdkNames.has(derived)) {
        lookup.modelNameByIR.set(model.name, derived);
        mapped.add(model.name);
        usedSdkNames.add(derived);
        break;
      }
    }
  }

  // In strict mode, skip Jaccard entirely
  if (options?.strictModelMatch) return;

  // Strategy 2b: Fall back to Jaccard field-similarity matching for whatever
  // no name-based pass could place. Each pair of a model and an SDK type that
  // fit is a candidate.
  const pairs: { model: string; sdk: string; fit: FieldFit; modelIndex: number; sdkIndex: number }[] = [];
  candidates.forEach((model, modelIndex) => {
    if (mapped.has(model.name)) return;

    const irFields = irModelFieldSignature(model);
    // Require ≥60% Jaccard AND enough fields in common (scaled by model size)
    const minIntersection = Math.max(3, Math.ceil(irFields.size * 0.5));
    sdkSignatures.forEach((sdk, sdkIndex) => {
      if (usedSdkNames.has(sdk.name)) return;
      // A model with an omitted field does not fit an SDK type without it.
      const fit = fieldFit(irFields, sdk.fields, omittedFields);
      if (fit && fit.score >= 0.6 && fit.intersection >= minIntersection) {
        pairs.push({ model: model.name, sdk: sdk.name, fit, modelIndex, sdkIndex });
      }
    });
  });

  // The best pair first. With equal scores, the first model of the document
  // comes first, and then the first SDK type of the surface. A pair gets its
  // SDK type when the model and the SDK type are free. Thus no model gets an
  // SDK type that a second model fits better, unless that model has a better
  // SDK type of its own.
  pairs.sort((a, b) => compareFit(a.fit, b.fit) || a.modelIndex - b.modelIndex || a.sdkIndex - b.sdkIndex);
  for (const pair of pairs) {
    if (mapped.has(pair.model) || usedSdkNames.has(pair.sdk)) continue;
    lookup.modelNameByIR.set(pair.model, pair.sdk);
    mapped.add(pair.model);
    usedSdkNames.add(pair.sdk);
  }
}

/**
 * Drop each entry of `modelNameByIR` that gives a model the name of a second
 * type of `spec`. After the call, each model and each enum of `spec` has a
 * name of its own: its entry, or its IR name when it has no entry. `spec`
 * holds the types that the run writes.
 *
 * - A type that keeps its IR name owns that name. An entry that gives the
 *   name to a second model is dropped, and that model keeps its IR name.
 *   When the owner is a model with no entry, it gets the entry of its own
 *   name: the SDK type of that name is that model.
 * - When two models get one SDK name and none of them has that IR name, the
 *   model that fits the SDK type best keeps its entry (`fitOf`), and each
 *   other entry is dropped. Equal scores go to the first model of `spec`.
 *   Two operations give one SDK type to two models in this way: the SDK has
 *   one type for the two bodies. A model that `fitOf` gives no fit does not
 *   keep the entry: it has an omitted field that the SDK type does not
 *   have. With no fit for each of the models, each entry is dropped.
 *
 * A dropped entry can free an IR name that a third entry points at, so the
 * check runs until no entry is dropped. Each pass drops an entry or stops.
 *
 * A model that loses its entry keeps its IR name. It does not go back to
 * the match for a second SDK type, so this check gives no model an SDK type
 * that the match did not give it.
 *
 * Models and enums are one namespace here: an emitter can write the two
 * into one directory. No entry gets a name that it did not have.
 */
function dropSharedModelNames(
  modelNameByIR: Map<string, string>,
  spec: Pick<ApiSpec, 'models' | 'enums'>,
  fitOf: (model: Model, sdkName: string) => FieldFit | undefined,
): void {
  const models = new Map(spec.models.map((m) => [m.name, m]));
  const modelNames = new Set(models.keys());
  // The models in the order of `spec`, and then the enums.
  const typeNames = [...modelNames, ...spec.enums.map((e) => e.name).filter((name) => !modelNames.has(name))];
  /** The sharer that keeps `sdkName`: the type with that IR name, or the model that fits the SDK type best. */
  const keeperOf = (sdkName: string, sharers: string[]): string | undefined => {
    if (sharers.includes(sdkName)) return sdkName;
    let keeper: string | undefined;
    let best: FieldFit | undefined;
    for (const name of sharers) {
      const model = models.get(name);
      const fit = model && fitOf(model, sdkName);
      // A later model must fit better: equal scores go to the first model.
      if (fit && (!best || compareFit(fit, best) < 0)) {
        keeper = name;
        best = fit;
      }
    }
    return keeper;
  };
  for (;;) {
    // SDK name → the types of the spec that an emitter writes below it.
    const writtenAs = new Map<string, string[]>();
    for (const name of typeNames) {
      const sdkName = modelNameByIR.get(name) ?? name;
      const sharers = writtenAs.get(sdkName);
      if (sharers) sharers.push(name);
      else writtenAs.set(sdkName, [name]);
    }
    let dropped = false;
    for (const [sdkName, sharers] of writtenAs) {
      if (sharers.length < 2) continue;
      const keeper = keeperOf(sdkName, sharers);
      for (const name of sharers) {
        // A type with another IR name has the SDK name from its entry.
        if (name !== keeper && modelNameByIR.delete(name)) dropped = true;
      }
      // An entry of an earlier strategy can keep the owner from the match
      // on its own name. Thus the owner gets that match here.
      if (modelNames.has(sdkName) && !modelNameByIR.has(sdkName)) modelNameByIR.set(sdkName, sdkName);
    }
    if (!dropped) return;
  }
}

/** Categories that can be patched by the overlay retry loop. */
const PATCHABLE_CATEGORIES = new Set(['symbol_removed', 'symbol_renamed']);

/** Check if a classified change is patchable by the overlay loop. */
export function isPatchableChange(change: ClassifiedChange): boolean {
  return PATCHABLE_CATEGORIES.has(change.category);
}

/**
 * Patch overlay with classified changes from a failed verification.
 * Adds explicit name mappings for symbols that were generated with wrong names.
 * Returns a new OverlayLookup (immutable).
 */
export function patchOverlay(overlay: OverlayLookup, changes: ClassifiedChange[], baseline: ApiSurface): OverlayLookup {
  const patched: OverlayLookup = {
    methodByOperation: new Map(overlay.methodByOperation),
    httpKeyByMethod: new Map(overlay.httpKeyByMethod),
    interfaceByName: new Map(overlay.interfaceByName),
    typeAliasByName: new Map(overlay.typeAliasByName),
    requiredExports: new Map(Array.from(overlay.requiredExports.entries()).map(([k, v]) => [k, new Set(v)])),
    modelNameByIR: new Map(overlay.modelNameByIR),
    fileBySymbol: new Map(overlay.fileBySymbol),
  };

  let warnedManifest = false;

  for (const c of changes) {
    if (!isPatchableChange(c)) continue;

    // symbol is the fqName, e.g. "ClassName.methodName" or "ClassName"
    const parts = c.symbol.split('.');
    if (parts.length === 2) {
      const [className, methodName] = parts;
      const baseClass = baseline.classes[className];
      if (baseClass && baseClass.methods[methodName]?.length > 0) {
        const httpKey = overlay.httpKeyByMethod.get(`${className}.${methodName}`);
        if (!httpKey && overlay.httpKeyByMethod.size === 0 && !warnedManifest) {
          console.warn(
            'Warning: No operations map in .oagen-manifest.json. Method-level violations cannot be auto-patched. ' +
              'Implement buildOperationsMap in your emitter for the self-correcting loop to resolve these.',
          );
          warnedManifest = true;
        }
        if (httpKey) {
          const method = baseClass.methods[methodName][0];
          patched.methodByOperation.set(httpKey, {
            className,
            methodName,
            params: method.params,
            returnType: method.returnType,
          });
        }
      }
      const baseIface = baseline.interfaces[className];
      if (baseIface) {
        patched.interfaceByName.set(className, className);
      }
    } else if (parts.length === 1) {
      const name = parts[0];
      if (baseline.interfaces[name]) {
        patched.interfaceByName.set(name, name);
      }
      if (baseline.typeAliases[name]) {
        patched.typeAliasByName.set(name, name);
      }
    }
  }

  return patched;
}
