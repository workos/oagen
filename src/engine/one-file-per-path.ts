import * as path from 'node:path';
import type { GeneratedFile } from './types.js';

/** The write options of a `GeneratedFile` that the writer and the target pass read. */
const WRITE_OPTIONS = ['skipIfExists', 'overwriteExisting', 'integrateTarget'] as const;
type WriteOption = (typeof WRITE_OPTIONS)[number];

/** The value that the engine reads when an entry does not set the option. */
const WRITE_OPTION_DEFAULT: Record<WriteOption, boolean> = {
  skipIfExists: false,
  overwriteExisting: false,
  integrateTarget: true,
};

/** One entry of a `SamePathConflict`. */
export interface SamePathEntry {
  /** The place of the entry in the list that the caller gave. */
  index: number;
  /** Where the entry comes from, for example `generateModels[3]`. */
  source: string;
  /** The path of the entry, as the emitter wrote it. */
  path: string;
}

/** The entries of a run that the writer resolves to one path, when they are not one file. */
export interface SamePathConflict {
  /** The path of the first entry, as the emitter wrote it. */
  path: string;
  /** Each entry that the writer resolves to this path, in the order of the run. */
  entries: SamePathEntry[];
  /** The first of `entries` that is not the same file as `entries[0]`. */
  other: SamePathEntry;
  /** What `other` does not share with `entries[0]`: the content, or the write options that differ. */
  differs: 'content' | WriteOption[];
}

/**
 * What `b` does not share with `a`, or `undefined` when the two are the same
 * file: the same content and the same write options. The writer and the
 * target pass read no other part of an entry. `headerPlacement` is in the
 * content already, because `applyFileHeaders` reads it.
 */
function differenceOf(a: GeneratedFile, b: GeneratedFile): SamePathConflict['differs'] | undefined {
  if (a.content !== b.content) return 'content';
  const options = WRITE_OPTIONS.filter(
    (option) => (a[option] ?? WRITE_OPTION_DEFAULT[option]) !== (b[option] ?? WRITE_OPTION_DEFAULT[option]),
  );
  return options.length > 0 ? options : undefined;
}

/**
 * The files of a run with one entry for each file, and the paths whose
 * entries are not one file.
 *
 * `files` holds the entries with their headers (`applyFileHeaders`), in the
 * order of the run. `sources[i]` tells where `files[i]` comes from. `dir` is
 * the directory of the writer.
 *
 * The function compares the paths as the writer resolves them:
 * `path.join(dir, file.path)`. Thus `types/Pet.txt`, `./types/Pet.txt` and
 * `types/x/../Pet.txt` are one path. Two names that differ only in the case
 * of a letter are two paths here, also on a disk that makes one file of
 * them.
 *
 * - Entries of one path with the same content and the same write options
 *   are one file. The result holds the first of them. It also holds the
 *   first entry of each other spelling of the path, because the manifest
 *   records the spelling. `conflicts` does not tell about such a path.
 * - Entries of one path that are not one file stay as they are, each in its
 *   place. The writer applies them in turn, as before. `conflicts` holds one
 *   record for such a path.
 *
 * `needed` holds the places of the entries that a second writer applies in
 * turn: the entries of a conflict of that writer. The result holds each of
 * them. A later entry that is the same file changes nothing for the writer
 * of `dir`, but the second writer can read it after an entry of another
 * content.
 *
 * `files` and `sources` of the result are the lists of the caller when the
 * function drops no entry.
 */
export function oneFileForEachPath(
  files: GeneratedFile[],
  sources: string[],
  dir: string,
  needed: ReadonlySet<number> = new Set(),
): { files: GeneratedFile[]; sources: string[]; conflicts: SamePathConflict[] } {
  const entriesOf = new Map<string, number[]>();
  files.forEach((file, index) => {
    const resolved = path.join(dir, file.path);
    const entries = entriesOf.get(resolved);
    if (entries) entries.push(index);
    else entriesOf.set(resolved, [index]);
  });

  const dropped = new Set<number>();
  const conflicts: SamePathConflict[] = [];
  for (const entries of entriesOf.values()) {
    if (entries.length < 2) continue;
    const first = files[entries[0]];
    const entryOf = (index: number): SamePathEntry => ({ index, source: sources[index], path: files[index].path });
    let conflict: SamePathConflict | undefined;
    for (const index of entries) {
      const differs = differenceOf(first, files[index]);
      if (differs === undefined) continue;
      conflict = { path: first.path, entries: entries.map(entryOf), other: entryOf(index), differs };
      break;
    }
    if (conflict) {
      conflicts.push(conflict);
      continue;
    }
    const spellings = new Set<string>();
    for (const index of entries) {
      if (spellings.has(files[index].path) && !needed.has(index)) dropped.add(index);
      else spellings.add(files[index].path);
    }
  }

  if (dropped.size === 0) return { files, sources, conflicts };
  const kept = <T>(list: T[]): T[] => list.filter((_, index) => !dropped.has(index));
  return { files: kept(files), sources: kept(sources), conflicts };
}

/**
 * The warning for one `SamePathConflict`. It names the path, the two entries
 * and what differs. `directory` tells which list the conflict is from: the
 * list of the output directory, or the list of the target pass.
 */
export function samePathWarning(conflict: SamePathConflict, directory: 'output' | 'target' = 'output'): string {
  const where = directory === 'target' ? ' of the target' : '';
  const label = (entry: SamePathEntry): string =>
    entry.path === conflict.path ? entry.source : `${entry.source} ("${entry.path}")`;
  const [differs, result] =
    conflict.differs === 'content'
      ? ['different content', 'thus the file on the disk can be the first, the last or a merge of them']
      : [`the same content and different write options (${conflict.differs.join(', ')})`, 'each with its own options'];
  return (
    `[oagen] Warning: ${label(conflict.entries[0])} and ${label(conflict.other)} return one path${where}, ` +
    `"${conflict.path}", with ${differs}. ${conflict.entries.length} files of the run have this path. The writer ` +
    `applies each one in turn, ${result}. Return one file for each path.`
  );
}
