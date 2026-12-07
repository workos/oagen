import * as fs from 'node:fs/promises';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import * as path from 'node:path';

/**
 * What a path held before the first change of it.
 *
 * - `absent`: nothing was there.
 * - `file`: a file, with its bytes and its permission bits. `id` is the
 *   identity of the file on the disk, and `names` tells how many names (hard
 *   links) it had. The record of a second name of a file has `nameOf`: the
 *   path of the first record of the same file. A change through one name
 *   changes each name, so the two records have the bytes from before the
 *   first of those changes.
 * - `directory`: a directory, with its permission bits.
 * - `link`: a symbolic link, with its text. A write through the link changes
 *   the path that the link names, and that path then has its own record
 *   (`keepForWrite`).
 * - `unread`: a file whose bytes the journal could not read.
 * - `other`: a path that no write of the step can change: a device, or a
 *   path that the journal could not look at.
 */
type State =
  | { was: 'absent' }
  | { was: 'file'; content: Buffer; mode: number; id: string; names: number; nameOf?: string }
  | { was: 'directory'; mode: number }
  | { was: 'link'; to: string }
  | { was: 'unread' }
  | { was: 'other' };

/**
 * One record of a `WriteJournal`: the state of a path before the step, or
 * one rename of the step.
 *
 * `path` is the path as the disk has it (`pathOnDisk`), and `shown` is the
 * path as the caller gave it, for a warning. A `renamed` record tells that
 * the step renamed `from` to `path`, and `id` is the identity of what it
 * moved.
 */
type Kept = { path: string; shown: string } & (State | { was: 'renamed'; from: string; id: string });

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

/** The identity of what is at a path: two names of one file give the same text. */
function identityOf(stat: Stats): string {
  return `${stat.dev}:${stat.ino}`;
}

/** The text of the symbolic link that is at `file` now, or `undefined` when the path is not a link. */
function linkAt(file: string): string | undefined {
  try {
    return lstatOrNull(file)?.isSymbolicLink() ? readlinkSync(file) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The path of a directory with each symbolic link resolved, in the letter
 * case that the disk has. For a directory that is not there, the result is
 * that path of the nearest parent that is there, with the other names as
 * given.
 */
function directoryOnDisk(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    const parent = path.dirname(dir);
    return parent === dir ? dir : path.join(directoryOnDisk(parent), path.basename(dir));
  }
}

/**
 * The name that the directory `dir` has for `name`. A disk that ignores the
 * case of a letter finds `Pet.ts` when the caller asks for `pet.ts`. The
 * result is then `Pet.ts`. It is `name` when nothing is there.
 */
function nameOnDisk(dir: string, name: string): string {
  const sameName = (other: string): boolean => other.toLowerCase() === name.toLowerCase();
  try {
    const file = path.join(dir, name);
    if (!lstatSync(file).isSymbolicLink()) {
      const stored = path.basename(realpathSync.native(file));
      return sameName(stored) ? stored : name;
    }
    // `realpath` follows a link, so read the name of a link from its directory.
    const entries = readdirSync(dir);
    return entries.includes(name) ? name : (entries.find(sameName) ?? name);
  } catch {
    return name;
  }
}

/**
 * `file` as an absolute path, read from the directory `from` as the disk
 * reads a path: one name at a time. The disk follows a link to a directory
 * before it reads the `..` that comes after the link. `path.resolve` does
 * not look at the disk: it removes a `..` together with the name before it.
 * For `alias/../hand.txt`, it thus gives the `hand.txt` beside `alias`. When
 * `alias` is a link to a directory, the disk gives the `hand.txt` beside
 * that directory.
 *
 * `from` is a directory with each symbolic link resolved. Without `from`, a
 * relative path starts at the directory of the process. The names after the
 * last `..` are as given.
 *
 * The disk gives an error for a `..` after a name that is not a directory,
 * so no write goes through such a path, and its record changes nothing. The
 * function does not throw for it.
 */
function resolveAsDisk(file: string, from?: string): string {
  // `path.resolve` reads the directory of the process only for a relative path.
  const absolute = (text: string): string => (from === undefined ? path.resolve(text) : path.resolve(from, text));
  const names: string[] = [];
  let start = file;
  for (let parent = path.dirname(start); parent !== start; parent = path.dirname(start)) {
    names.unshift(path.basename(start));
    start = parent;
  }
  // Without a `..`, `path.resolve` and the disk give the same path.
  if (!names.includes('..')) return absolute(file);
  let current = absolute(start);
  for (const name of names) {
    current = name === '..' ? path.dirname(directoryOnDisk(current)) : path.join(current, name);
  }
  return current;
}

/**
 * The path of `file` as the disk has it: each symbolic link of the directory
 * part resolved, and the last part with the name that the disk has for it.
 * The journal reads this path one time for a record, and it puts the record
 * back at this path. Thus two spellings of one path are one record, and a
 * record does not depend on a link that the step can change.
 */
function pathOnDisk(file: string): string {
  const resolved = resolveAsDisk(file);
  const dir = path.dirname(resolved);
  if (dir === resolved) return resolved;
  const onDisk = directoryOnDisk(dir);
  return path.join(onDisk, nameOnDisk(onDisk, path.basename(resolved)));
}

/** What `file` holds now. The function does not throw. */
function stateOf(file: string): State {
  try {
    const stat = lstatOrNull(file);
    if (stat === null) return { was: 'absent' };
    const mode = stat.mode & 0o777;
    if (stat.isSymbolicLink()) return { was: 'link', to: readlinkSync(file) };
    if (stat.isDirectory()) return { was: 'directory', mode };
    if (!stat.isFile()) return { was: 'other' };
    try {
      return { was: 'file', content: readFileSync(file), mode, id: identityOf(stat), names: stat.nlink };
    } catch {
      return { was: 'unread' };
    }
  } catch {
    return { was: 'other' };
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

/**
 * Give the last part of `file` the letter case of the record. On a disk
 * that ignores the case of a letter, the path can be there with another
 * case: the step renamed it, or it wrote the path with another spelling.
 */
function giveNameOfRecord(file: string): void {
  const dir = path.dirname(file);
  const name = path.basename(file);
  const stored = nameOnDisk(dir, name);
  if (stored === name) return;
  // A rename to a name that differs only in the case of a letter can do
  // nothing on such a disk, so the rename goes through a temporary name.
  const temp = path.join(dir, `.oagen-case-${process.pid}-${Date.now()}-${name}`);
  renameSync(path.join(dir, stored), temp);
  try {
    renameSync(temp, file);
  } catch (error) {
    // Do not leave the path at the temporary name.
    renameSync(temp, path.join(dir, stored));
    throw error;
  }
}

/**
 * Make `name` a name of the file at `first` again, when the two paths hold
 * two files now. The step removed one of the names, and `putBack` wrote a
 * file of its own there. The function throws when it cannot.
 */
function linkAgain(first: string, name: string): void {
  const file = lstatOrNull(first);
  const other = lstatOrNull(name);
  if (!file?.isFile() || !other?.isFile() || identityOf(file) === identityOf(other)) return;
  // Make the link at a temporary name and rename it over `name`. If the
  // link stops, `name` keeps its file.
  const temp = path.join(path.dirname(name), `.oagen-link-${process.pid}-${Date.now()}-${path.basename(name)}`);
  linkSync(first, temp);
  try {
    renameSync(temp, name);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Make `kept.path` hold what the record tells. The function throws when it
 * cannot.
 *
 * It returns `'later'` for a path that was not there and holds a directory
 * now: a directory that the step made. `restore` removes such a directory
 * after each other path, when the files that the step wrote below it are
 * gone.
 */
function putBack(kept: Kept): 'done' | 'later' {
  // The journal could not look at the path, so it does not look again.
  if (kept.was === 'other') return 'done';
  if (kept.was === 'unread') throw new Error(`the journal does not have the bytes of ${kept.path}`);
  const file = kept.path;
  const now = lstatOrNull(file);
  switch (kept.was) {
    case 'absent':
      if (now === null) return 'done';
      if (now.isDirectory()) return 'later';
      rmSync(file, { force: true });
      return 'done';
    case 'file': {
      // Write into the file that is at the path only when it is the file of
      // the record, or a file with no other name. A rename of the step can
      // have put a file with two names there, and a write into it changes
      // its other name too.
      const sameFile = now !== null && now.isFile() && (identityOf(now) === kept.id || now.nlink === 1);
      // The path holds its bytes: no write. A file that a step kept and did
      // not change thus keeps its modification time.
      if (!(sameFile && (now.mode & 0o777) === kept.mode && readFileSync(file).equals(kept.content))) {
        // Remove a file with another name, and a link: a rename of the step
        // put it there, and the write must not go through it. A directory
        // at the path stays, and the write then throws.
        if (now !== null && !sameFile && !now.isDirectory()) rmSync(file, { force: true });
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, kept.content, { mode: kept.mode });
        // `mode` applies only to a file that the write creates. The step
        // can have written the path already.
        chmodSync(file, kept.mode);
      }
      giveNameOfRecord(file);
      return 'done';
    }
    case 'directory':
      // The step removed the directory. A file or a link can be at the path now.
      if (now !== null && !now.isDirectory()) rmSync(file, { force: true });
      if (!now?.isDirectory()) mkdirSync(file, { recursive: true, mode: kept.mode });
      if ((lstatSync(file).mode & 0o777) !== kept.mode) chmodSync(file, kept.mode);
      giveNameOfRecord(file);
      return 'done';
    case 'link':
      if (!(now?.isSymbolicLink() && readlinkSync(file) === kept.to)) {
        // A directory at the path stays, and the removal then throws.
        if (now !== null) rmSync(file, { force: true });
        mkdirSync(path.dirname(file), { recursive: true });
        symlinkSync(kept.to, file);
      }
      giveNameOfRecord(file);
      return 'done';
    case 'renamed':
      // Rename back when the new name holds what the step moved there, and
      // the old name is free.
      if (now !== null && identityOf(now) === kept.id && lstatOrNull(kept.from) === null) {
        try {
          mkdirSync(path.dirname(kept.from), { recursive: true });
          renameSync(file, kept.from);
        } catch (error) {
          // The records of the two names put a file or a link back from the
          // bytes and the text that the journal has. Only a directory needs
          // this rename.
          if (now.isDirectory()) throw error;
        }
      }
      return 'done';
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
 * - **A record has the path that the disk has** (`pathOnDisk`). Two
 *   spellings of one path are thus one record: `a/../b.ts`, a path through
 *   a link to a directory, or `pet.ts` for `Pet.ts` on a disk that ignores
 *   the case of a letter. `restore` gives the path that letter case again.
 *   The journal reads a `..` as the disk does, after the link to a directory
 *   that comes before it (`resolveAsDisk`). This is true for the path of a
 *   call and for the text of a link.
 * - **A file with two names has one state.** A change through one hard
 *   link changes each name of the file. The record of a second name thus
 *   takes the bytes of the first record of that file, and `restore` makes
 *   the paths names of one file again. The journal knows only the names
 *   that the step used. When the step removed each of them, and the file
 *   has one more name, the paths come back with their bytes as a file of
 *   their own, and the warning names the first of them.
 * - **A record tells what to put back, and the disk tells what a change
 *   touches.** The step can move a link or rename a file after the journal
 *   made a record. Thus the journal reads the disk again before each change
 *   (`keepForWrite`, `keepMissingDirectories`), and it does not read a
 *   record for that.
 * - **Put back in reverse order.** `restore` reads the records from the last
 *   to the first. Before that, it puts back a directory whose path holds a
 *   file now, because the records of the paths below it need it. After
 *   that, it removes the directories that the step made. It renames a path
 *   back only when the path still holds what the step moved there.
 *
 * No function of the journal throws. A step thus stops only with the error
 * of one of its own changes, and `restore` puts back each path that it can
 * when it cannot look at another one.
 *
 * The journal reads and writes with the synchronous calls of `fs`. A record
 * is thus complete before the change starts, and the retry of `verify`,
 * which is synchronous, uses the same class. The journal holds the bytes in
 * memory. It does not help when the process is killed.
 */
export class WriteJournal {
  private records: Kept[] = [];
  private readonly byPath = new Map<string, Kept>();
  /** The first record of each file that has more than one name. */
  private readonly byIdentity = new Map<string, Kept>();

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
   * path too. It reads the link from the disk at the time of the call.
   */
  keepForWrite(file: string): void {
    // A link can name itself through other links: stop at a path that this call read.
    const seen = new Set<string>();
    let current = file;
    for (;;) {
      const { path: onDisk } = this.record(current);
      if (seen.has(onDisk)) return;
      seen.add(onDisk);
      // Follow the link that is at the path now, not the record of the path.
      // The record is the state before the step, and the step can have put
      // a link there after it: the case repair of the writer renames a link
      // to the path of the run. The text of a link is relative to the
      // directory that holds the link, and the disk reads a `..` of the text
      // after the link to a directory that comes before it.
      const to = linkAt(onDisk);
      if (to === undefined) return;
      current = resolveAsDisk(to, path.dirname(onDisk));
    }
  }

  /**
   * Keep each directory of `dir` that is not there, before a recursive
   * `mkdir` of `dir`. `restore` removes each of them when it holds no file.
   */
  keepMissingDirectories(dir: string): void {
    const missing: string[] = [];
    try {
      for (let current = resolveAsDisk(dir); lstatOrNull(current) === null; current = path.dirname(current)) {
        missing.push(current);
        if (path.dirname(current) === current) break;
      }
    } catch {
      // The journal cannot look at a parent. `mkdir` stops there too.
      return;
    }
    // A parent goes first. The step can have removed it before, and the
    // journal then has a record that tells that it was a directory.
    for (const directory of missing.reverse()) this.keep(directory);
  }

  /**
   * Keep the two paths of a rename, before the rename. The result is the
   * path that the disk has for `from` at that time, for `renamed`.
   */
  keepForRename(from: string, to: string): string {
    const source = this.record(from).path;
    this.record(to);
    return source;
  }

  /**
   * Record that the step renamed `source` to `to`, after the rename.
   * `source` is the result of `keepForRename`. `restore` renames back only
   * when `to` still holds what this rename moved.
   */
  renamed(source: string, to: string): void {
    let moved: Stats | null;
    try {
      moved = lstatOrNull(to);
    } catch {
      // The journal cannot look at the new name. The records of the two
      // names put a file or a link back with no rename.
      return;
    }
    if (moved === null) return;
    this.records.push({ path: pathOnDisk(to), shown: to, was: 'renamed', from: source, id: identityOf(moved) });
  }

  /** Drop the record of `file`: the caller did not change the path. */
  forget(file: string): void {
    const key = pathOnDisk(file);
    const record = this.byPath.get(key);
    if (!record) return;
    this.byPath.delete(key);
    this.records = this.records.filter((other) => other !== record);
    if (record.was === 'file' && this.byIdentity.get(record.id) === record) this.byIdentity.delete(record.id);
  }

  /**
   * Put each path back, the last record first, and empty the journal. The
   * function does not throw.
   *
   * A path that cannot be put back does not stop the others. One warning
   * then names each such path, and the function returns them. `what` gives
   * the words of that warning: the step that stopped, and what its paths
   * are. The caller throws the error of the step, not an error of this
   * function.
   */
  restore(what: { stopped: string; paths: string }): string[] {
    const lost = new Set<string>();
    // No error of this function reaches the caller: each step for a record
    // goes through `attempt`, which puts the record in `lost`.
    const attempt = (record: Kept, step: () => void): void => {
      try {
        step();
      } catch {
        lost.add(record.shown);
      }
    };
    const madeDirectories: Kept[] = [];
    // First, each directory whose path holds a file or a link now: the step
    // removed the directory and wrote there. A record of a path below it
    // needs the directory, and that record can come after this one.
    for (const record of this.records) {
      attempt(record, () => {
        if (record.was === 'directory' && lstatOrNull(record.path)?.isDirectory() === false) putBack(record);
      });
    }
    for (const record of [...this.records].reverse()) {
      attempt(record, () => {
        if (putBack(record) === 'later') madeDirectories.push(record);
      });
    }
    // The names of one file. A name that the step removed is a file of its
    // own now, with the bytes of the record: make the paths names of one
    // file again.
    for (const [id, names] of this.namesOfOneFile()) {
      attempt(names[0], () => {
        const holdsTheFile = (record: Kept): boolean => {
          const now = lstatOrNull(record.path);
          return now !== null && now.isFile() && identityOf(now) === id;
        };
        // A path that still holds the file, so that a name without a record
        // stays a name of it too. A path that the journal cannot look at is
        // not that path.
        const kept = names.find((record) => !lost.has(record.shown) && holdsTheFile(record)) ?? names[0];
        for (const record of names) {
          if (record !== kept && !lost.has(record.shown)) attempt(record, () => linkAgain(kept.path, record.path));
        }
        // The file must have as many names as before. It has fewer when it
        // had a name that the journal has no record for, and the step
        // removed each name that it has a record for. Those paths are back
        // with their bytes, and they are not names of that file now.
        const first = names[0];
        const now = lstatOrNull(kept.path);
        if (first.was === 'file' && !(now?.isFile() && now.nlink === first.names)) lost.add(first.shown);
      });
    }
    // The directories that the step made, the longest path first: a
    // directory below another one goes first.
    for (const record of madeDirectories.sort((a, b) => b.path.length - a.path.length)) {
      attempt(record, () => {
        if (lstatOrNull(record.path)?.isDirectory()) removeEmptyDirectories(record.path);
      });
    }
    const total = this.size;
    this.records = [];
    this.byPath.clear();
    this.byIdentity.clear();
    if (lost.size > 0) {
      console.warn(
        `[oagen] ${what.stopped} stopped, and ${lost.size} of the ${total} ${what.paths} could not be written back:\n` +
          [...lost].map((file) => `  ${file}`).join('\n'),
      );
    }
    return [...lost];
  }

  /** The records of each file that has two names or more, by the identity of the file. */
  private namesOfOneFile(): Map<string, Kept[]> {
    const names = new Map<string, Kept[]>();
    for (const record of this.records) {
      if (record.was !== 'file' || !this.byIdentity.has(record.id)) continue;
      names.set(record.id, [...(names.get(record.id) ?? []), record]);
    }
    return names;
  }

  /** The record of `file`. The first call for a path reads the disk. */
  private record(file: string): Kept {
    const onDisk = pathOnDisk(file);
    const known = this.byPath.get(onDisk);
    if (known) return known;
    const record: Kept = { path: onDisk, shown: file, ...stateOf(onDisk) };
    if (record.was === 'file') {
      // A second name of a file that has a record. A change through the
      // first name can have changed the bytes already, so take the bytes of
      // that record. The step can have removed the first name, and this
      // name is then the one name that the file has now.
      const first = this.byIdentity.get(record.id);
      if (first?.was === 'file') {
        record.content = first.content;
        record.nameOf = first.path;
      } else if (record.names > 1) this.byIdentity.set(record.id, record);
    }
    this.byPath.set(onDisk, record);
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
  /**
   * Rename a file or a link. The journal has the bytes of a file and the
   * text of a link, so it can put the two names back in each case. It has
   * no record for the files of a directory. Thus it puts a directory back
   * only with a rename, when the old name is free at that time.
   */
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
      const source = journal?.keepForRename(from, to);
      await fs.rename(from, to);
      if (source !== undefined) journal?.renamed(source, to);
    },
  };
}
