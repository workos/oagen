import * as fs from 'node:fs/promises';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import * as path from 'node:path';

/**
 * One record of a `WriteJournal`: what `path` held before the first change
 * of it. `renamed` is not a state. It records one rename of the step, from
 * `from` to `path`.
 *
 * - `absent`: nothing was there.
 * - `file`: a file, with its bytes and its permission bits.
 * - `directory`: a directory, with its permission bits.
 * - `link`: a symbolic link, with its text. A write through the link changes
 *   the path that the link names, and that path then has its own record
 *   (`keepForWrite`).
 * - `unread`: a file whose bytes the journal could not read.
 * - `other`: a path that no write of the step can change: a device, or a
 *   path that the journal could not look at.
 */
type Kept =
  | { path: string; was: 'absent' }
  | { path: string; was: 'file'; content: Buffer; mode: number }
  | { path: string; was: 'directory'; mode: number }
  | { path: string; was: 'link'; to: string }
  | { path: string; was: 'unread' }
  | { path: string; was: 'other' }
  | { path: string; was: 'renamed'; from: string };

/** `lstat` of a path, or `null` when nothing is there. */
function lstatOrNull(file: string): Stats | null {
  try {
    return lstatSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // `ENOTDIR`: a part of the path is a file, so nothing can be there.
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

/** What `file` holds now. The function does not throw. */
function stateOf(file: string): Kept {
  try {
    const stat = lstatOrNull(file);
    if (stat === null) return { path: file, was: 'absent' };
    const mode = stat.mode & 0o777;
    if (stat.isSymbolicLink()) return { path: file, was: 'link', to: readlinkSync(file) };
    if (stat.isDirectory()) return { path: file, was: 'directory', mode };
    if (!stat.isFile()) return { path: file, was: 'other' };
    try {
      return { path: file, was: 'file', content: readFileSync(file), mode };
    } catch {
      return { path: file, was: 'unread' };
    }
  } catch {
    return { path: file, was: 'other' };
  }
}

/**
 * Remove `dir` and each directory below it, when they hold no file. A
 * directory that holds a file stays, and the function then throws.
 */
function removeEmptyDirectories(dir: string): void {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (lstatSync(full).isDirectory()) removeEmptyDirectories(full);
  }
  rmdirSync(dir);
}

/** Make `kept.path` hold what the record tells. The function throws when it cannot. */
function putBack(kept: Kept): void {
  const file = kept.path;
  const now = lstatOrNull(file);
  switch (kept.was) {
    case 'absent':
      if (now === null) return;
      // A directory that the step made. The records of the files below it
      // come after this record, so those files are gone already.
      if (now.isDirectory()) removeEmptyDirectories(file);
      else rmSync(file, { force: true });
      return;
    case 'file':
      // The path holds its bytes: no write. A file that a step kept and did
      // not change thus keeps its modification time.
      if (now?.isFile() && (now.mode & 0o777) === kept.mode && readFileSync(file).equals(kept.content)) return;
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, kept.content, { mode: kept.mode });
      // `mode` applies only to a file that the write creates. The step can
      // have written the path already.
      chmodSync(file, kept.mode);
      return;
    case 'directory':
      if (now?.isDirectory()) return;
      mkdirSync(file, { recursive: true, mode: kept.mode });
      chmodSync(file, kept.mode);
      return;
    case 'link':
      if (now?.isSymbolicLink() && readlinkSync(file) === kept.to) return;
      if (now !== null) rmSync(file, { force: true });
      mkdirSync(path.dirname(file), { recursive: true });
      symlinkSync(kept.to, file);
      return;
    case 'renamed':
      // Rename back when the new name is there and the old name is free.
      if (now !== null && lstatOrNull(kept.from) === null) renameSync(file, kept.from);
      return;
    case 'unread':
      throw new Error(`the journal does not have the bytes of ${file}`);
    case 'other':
      return;
  }
}

/**
 * The journal of a step that changes files: what each path held before the
 * first change of it. `restore` puts each path back. With it, a step that
 * stops leaves the disk as it was before the step.
 *
 * Two steps use it. The write step of `generate` keeps each path that it
 * writes, removes or renames in the output directory and in the target
 * (`diskOf`). The overlay retry of `verify` keeps each generated file that
 * it deletes before the regeneration.
 *
 * - **Keep before the change.** The journal reads a path one time. A second
 *   call for the same path does nothing, so the record is the state before
 *   the step. Thus two writes to one path (two entries of an emitter with
 *   one path, or a write and then the format command) put back the bytes
 *   from before the first of them.
 * - **Put back in reverse order.** `restore` reads the records from the last
 *   to the first. Two names of one file (a symbolic link, or two spellings
 *   on a disk that ignores the case of a letter) thus end with the state of
 *   the first record.
 *
 * The journal reads and writes with the synchronous calls of `fs`. A record
 * is thus complete before the change starts, and the retry of `verify`,
 * which is synchronous, uses the same class. The journal holds the bytes in
 * memory. It does not help when the process is killed.
 */
export class WriteJournal {
  private records: Kept[] = [];
  private readonly byPath = new Map<string, Kept>();

  /** How many paths the journal has a record for. */
  get size(): number {
    return this.byPath.size;
  }

  /**
   * Keep what `file` holds now, before a removal or a rename of it. For a
   * write, call `keepForWrite`. The first call for a path wins. The function
   * does not throw.
   *
   * It returns `false` when the path holds a file and the journal could not
   * read its bytes. `restore` cannot put such a file back, and its warning
   * names the path. A caller that can leave the file alone does so.
   */
  keep(file: string): boolean {
    return this.record(file).was !== 'unread';
  }

  /**
   * Keep `file` before a write of its content. A write through a symbolic
   * link changes the path that the link names, so the journal keeps that
   * path too.
   */
  keepForWrite(file: string): void {
    // A link can name itself through other links: stop at a path that this call read.
    const seen = new Set<string>();
    let current = file;
    for (;;) {
      const key = path.resolve(current);
      if (seen.has(key)) return;
      seen.add(key);
      const record = this.record(current);
      if (record.was !== 'link') return;
      current = path.resolve(path.dirname(key), record.to);
    }
  }

  /**
   * Keep the first directory of `dir` that is not there, before a recursive
   * `mkdir` of `dir`. `restore` removes that directory, and the directories
   * that the step made below it, when they hold no file.
   */
  keepMissingDirectories(dir: string): void {
    let missing: string | undefined;
    try {
      for (let current = path.resolve(dir); lstatOrNull(current) === null; current = path.dirname(current)) {
        missing = current;
        if (path.dirname(current) === current) break;
      }
    } catch {
      // The journal cannot look at a parent. `mkdir` stops there too.
      return;
    }
    if (missing !== undefined) this.keep(missing);
  }

  /** Record that the step renamed `from` to `to`. The caller keeps the two paths before the rename. */
  renamed(from: string, to: string): void {
    this.records.push({ path: to, was: 'renamed', from });
  }

  /** Drop the record of `file`: the caller did not change the path. */
  forget(file: string): void {
    const key = path.resolve(file);
    const record = this.byPath.get(key);
    if (!record) return;
    this.byPath.delete(key);
    this.records = this.records.filter((other) => other !== record);
  }

  /**
   * Put each path back, the last record first, and empty the journal.
   *
   * A path that cannot be put back does not stop the others. One warning
   * then names each such path, and the function returns them. `what` gives
   * the words of that warning: the step that stopped, and what its paths
   * are. The caller throws the error of the step, not an error of this
   * function.
   */
  restore(what: { stopped: string; paths: string }): string[] {
    const lost = new Set<string>();
    for (const record of [...this.records].reverse()) {
      try {
        putBack(record);
      } catch {
        lost.add(record.path);
      }
    }
    const total = this.size;
    this.records = [];
    this.byPath.clear();
    if (lost.size > 0) {
      console.warn(
        `[oagen] ${what.stopped} stopped, and ${lost.size} of the ${total} ${what.paths} could not be written back:\n` +
          [...lost].map((file) => `  ${file}`).join('\n'),
      );
    }
    return [...lost];
  }

  /** The record of `file`. The first call for a path reads the disk. */
  private record(file: string): Kept {
    const key = path.resolve(file);
    const known = this.byPath.get(key);
    if (known) return known;
    const record = stateOf(file);
    this.byPath.set(key, record);
    this.records.push(record);
    return record;
  }
}

/** The calls of a step that change the disk. */
export interface Disk {
  /** Write `content` to `file` as UTF-8. */
  writeFile(file: string, content: string): Promise<void>;
  /** Make `dir` and each parent of it that is not there. */
  mkdir(dir: string): Promise<void>;
  unlink(file: string): Promise<void>;
  rmdir(dir: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

/**
 * The calls that change the disk, for a step with the given journal. Each
 * call keeps in the journal what its path holds, and then it makes the
 * change. Without a journal, each call only makes the change.
 *
 * A function of the write step changes the disk through these calls, and
 * not through `fs`. Then no change can miss the journal.
 */
export function diskOf(journal?: WriteJournal): Disk {
  return {
    async writeFile(file, content) {
      journal?.keepForWrite(file);
      await fs.writeFile(file, content, 'utf-8');
    },
    async mkdir(dir) {
      journal?.keepMissingDirectories(dir);
      await fs.mkdir(dir, { recursive: true });
    },
    async unlink(file) {
      journal?.keep(file);
      await fs.unlink(file);
    },
    async rmdir(dir) {
      journal?.keep(dir);
      await fs.rmdir(dir);
    },
    async rename(from, to) {
      journal?.keep(from);
      journal?.keep(to);
      await fs.rename(from, to);
      journal?.renamed(from, to);
    },
  };
}
