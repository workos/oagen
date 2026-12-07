import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { canonicalServiceKey } from './scoped-services.js';
import { diskOf, type Disk, type WriteJournal } from './write-journal.js';

/**
 * Prune-manifest support for `oagen generate`.
 *
 * The manifest records every auto-generated file emitted on the previous run,
 * relative to the directory it lives in (either the `--output` standalone dir
 * or the `--target` integration dir).  On the next run we diff the previous
 * list against the current emission set and delete anything that's no longer
 * produced — preventing stale-file accumulation across regens.
 *
 * Design notes:
 *  - The manifest is versioned so future format changes can be handled safely.
 *  - Paths are stored sorted for deterministic diffs in git.
 *  - Deletion is gated on a header guard when one is available: we only remove
 *    files whose contents start with the auto-generated header.  This protects
 *    a hand-maintained file that happens to share a name with a previously
 *    generated one (extremely rare, but worth catching).
 *  - On first adoption (no previous manifest), pruning is skipped and a
 *    one-line notice is printed — no surprise deletions.
 */

export const MANIFEST_FILENAME = '.oagen-manifest.json';
const MANIFEST_VERSION = 2;

export interface Manifest {
  /** Schema version.  Bump when the format changes incompatibly. */
  version: number;
  /** Emitter language (e.g. "python").  Used only as a consistency hint. */
  language: string;
  /** Human-readable or package-level SDK identity (e.g. "acme-php"). */
  sdkName?: string;
  /** SHA-256 hash of the source OpenAPI spec used for generation. */
  specSha?: string;
  /** Path or reference to the source spec. */
  specPath?: string;
  /** Git SHA or version of the emitter code used. */
  emitterSha?: string;
  /** Emitter version string if available. */
  emitterVersion?: string;
  /** SHA-256 hash of the effective oagen.config.ts after resolution. */
  configSha?: string;
  /** Version of the compat snapshot/report schema expected by this generation. */
  compatSchemaVersion?: string;
  /** Sorted list of paths, relative to the manifest's containing directory. */
  files: string[];
  /** Maps "METHOD /path" to SDK method + service property name. */
  operations?: Record<string, unknown>;
  /**
   * Present, and `true`, when the directory was generated with
   * `--public-client`. A run in the other mode refuses to write over it: a
   * file that survives a mode change can keep members the other mode never
   * writes.
   */
  publicClient?: boolean;
}

export interface PruneResult {
  /** Paths actually deleted. */
  pruned: string[];
  /** Paths skipped because the header guard didn't match (preserved). */
  preserved: string[];
  /** Paths already absent on disk (nothing to do). */
  missing: string[];
}

/** Read `.oagen-manifest.json` from a directory.  Returns null if absent or malformed. */
export async function readManifest(dir: string): Promise<Manifest | null> {
  const manifestPath = path.join(dir, MANIFEST_FILENAME);
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, 'utf-8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Manifest>;
    if (
      typeof parsed.version !== 'number' ||
      typeof parsed.language !== 'string' ||
      !Array.isArray(parsed.files) ||
      !parsed.files.every((p): p is string => typeof p === 'string')
    ) {
      return null;
    }
    if (parsed.version > MANIFEST_VERSION) {
      console.warn(
        `[oagen] ${MANIFEST_FILENAME} schema version ${parsed.version} is newer than supported (${MANIFEST_VERSION}); ignoring for pruning.`,
      );
      return null;
    }
    // v1 manifests are forward-compatible — new fields are simply absent
    return parsed as Manifest;
  } catch {
    return null;
  }
}

/** Options for writing a manifest. */
export interface WriteManifestOpts {
  language: string;
  files: Iterable<string>;
  sdkName?: string;
  specSha?: string;
  specPath?: string;
  emitterSha?: string;
  emitterVersion?: string;
  configSha?: string;
  compatSchemaVersion?: string;
  operations?: Record<string, unknown>;
  /** Record that the directory holds a public-client SDK (see `Manifest.publicClient`). */
  publicClient?: boolean;
}

/**
 * Write `.oagen-manifest.json` to a directory with sorted paths.
 *
 * With `journal`, the function keeps the manifest of the earlier run in it
 * before the write (`WriteJournal`).
 */
export async function writeManifest(dir: string, opts: WriteManifestOpts, journal?: WriteJournal): Promise<void> {
  const manifestPath = path.join(dir, MANIFEST_FILENAME);
  const manifest: Manifest = {
    version: MANIFEST_VERSION,
    language: opts.language,
    ...(opts.sdkName !== undefined ? { sdkName: opts.sdkName } : {}),
    ...(opts.specSha !== undefined ? { specSha: opts.specSha } : {}),
    ...(opts.specPath !== undefined ? { specPath: opts.specPath } : {}),
    ...(opts.emitterSha !== undefined ? { emitterSha: opts.emitterSha } : {}),
    ...(opts.emitterVersion !== undefined ? { emitterVersion: opts.emitterVersion } : {}),
    ...(opts.configSha !== undefined ? { configSha: opts.configSha } : {}),
    ...(opts.compatSchemaVersion !== undefined ? { compatSchemaVersion: opts.compatSchemaVersion } : {}),
    files: [...new Set(opts.files)].sort(),
    ...(opts.operations !== undefined ? { operations: opts.operations } : {}),
    ...(opts.publicClient ? { publicClient: true } : {}),
  };
  const disk = diskOf(journal);
  await disk.mkdir(dir);
  await disk.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

/** Return the set of previous paths no longer present in the current emission. */
export function computeStalePaths(prev: Manifest, currentPaths: Iterable<string>): string[] {
  const current = new Set(currentPaths);
  return prev.files.filter((p) => !current.has(p)).sort();
}

/**
 * Merge a scoped run's emitted records into the prior manifest's records.
 *
 * A scoped (`--services`) run only emits files for the selected services, but it
 * must NOT discard the prior manifest's record of unselected services' files
 * records. The result unions prior + scoped file paths and shallow-merges the
 * operations maps, with scoped operations overriding prior entries for the same
 * "METHOD /path" key (a re-emission updates that operation's record).
 *
 * When `prev` is null (the first-ever run is scoped) there is nothing to
 * preserve, so the scoped subset is returned unchanged — matching the
 * first-adoption behavior of a full run.
 */
export function mergeScopedManifestRecords(
  prev: Manifest | null,
  scopedFiles: Iterable<string>,
  scopedOperations?: Record<string, unknown>,
): { files: string[]; operations?: Record<string, unknown> } {
  const scopedFileList = [...scopedFiles];
  if (!prev) {
    return { files: scopedFileList, operations: scopedOperations };
  }
  const files = [...new Set([...prev.files, ...scopedFileList])].sort();
  const priorOps = prev.operations;
  const operations = priorOps || scopedOperations ? { ...priorOps, ...scopedOperations } : undefined;
  return { files, operations };
}

/**
 * Extract the set of services a prior manifest records as already generated on
 * disk, as canonical (casing/separator-insensitive) keys.
 *
 * The manifest's `operations` map carries each operation's owning `service`
 * (snake_case for most emitters, camelCase for Kotlin). A scoped (`--services`)
 * run uses this to tell "service in the spec that is already on disk" apart from
 * "service the spec just added that this SDK has never generated" — only the
 * former may be wired into aggregate/barrel/client files alongside the
 * selection, so a brand-new out-of-scope service is never referenced by files
 * whose implementation this run does not emit.
 *
 * Returns an empty set when the manifest is null or carries no operations
 * (a legacy manifest with no operations data); callers treat that as "present
 * set unknown" and fall back to not narrowing the surface.
 */
export function manifestServiceKeys(manifest: Manifest | null): Set<string> {
  const keys = new Set<string>();
  const ops = manifest?.operations;
  if (!ops) return keys;
  for (const value of Object.values(ops)) {
    const entries = Array.isArray(value) ? value : [value];
    for (const entry of entries) {
      const service = (entry as { service?: unknown } | null)?.service;
      if (typeof service === 'string' && service.length > 0) {
        keys.add(canonicalServiceKey(service));
      }
    }
  }
  return keys;
}

/**
 * Delete stale files from `dir`.
 *
 * When `header` is provided, a file is only deleted if its contents start with
 * that header — so hand-maintained files that somehow collide with a previously
 * generated path can't be clobbered.  When `header` is omitted, the guard is
 * skipped (useful for non-source artifacts like fixture JSON).
 *
 * Returns lists for reporting.  Empty parent directories are removed after
 * deletion, up to (but not including) `dir` itself.
 *
 * With `journal`, the function keeps in it each file and each directory
 * that it removes (`WriteJournal`).
 */
export async function pruneStaleFiles(
  dir: string,
  paths: string[],
  opts: { header?: string; journal?: WriteJournal } = {},
): Promise<PruneResult> {
  const pruned: string[] = [];
  const preserved: string[] = [];
  const missing: string[] = [];
  const disk = diskOf(opts.journal);

  for (const relPath of paths) {
    const fullPath = path.join(dir, relPath);
    let content: string;
    try {
      content = await fs.readFile(fullPath, 'utf-8');
    } catch {
      missing.push(relPath);
      continue;
    }
    if (opts.header && !content.startsWith(opts.header)) {
      preserved.push(relPath);
      continue;
    }
    try {
      await disk.unlink(fullPath);
      pruned.push(relPath);
    } catch {
      // Racing deletion or permission issue — treat as missing rather than fatal.
      missing.push(relPath);
      continue;
    }
    await removeEmptyParents(path.dirname(fullPath), dir, disk);
  }

  return { pruned, preserved, missing };
}

/**
 * Walk up from `startDir` removing empty directories until we hit `stopDir`
 * (exclusive) or a non-empty directory.  Silently ignores errors.
 */
async function removeEmptyParents(startDir: string, stopDir: string, disk: Disk): Promise<void> {
  let current = path.resolve(startDir);
  const stop = path.resolve(stopDir);
  while (current.startsWith(stop + path.sep) && current !== stop) {
    let entries: string[];
    try {
      entries = await fs.readdir(current);
    } catch {
      return;
    }
    if (entries.length > 0) return;
    try {
      await disk.rmdir(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}
