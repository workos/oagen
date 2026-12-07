import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diskOf, WriteJournal } from '../../src/engine/write-journal.js';

// Follow-up of #818. A step that changes files keeps in a `WriteJournal`
// what each path holds before the first change of it. When the step stops,
// `restore` puts each path back. The write step of `generate` and the
// overlay retry of `verify` use the same journal.

type Tree = Record<string, string>;
const NAME_OF = ', a name of the file of ';

/**
 * Each path below `dir`: a file with its mode and its bytes, a directory
 * with its mode, a link with its text. Each name of a file with more than
 * one name (hard links) also tells the first path of that file.
 */
function readTree(dir: string, root = dir, names = new Map<string, string>()): Tree {
  const tree: Tree = {};
  if (!existsSync(dir)) return tree;
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    const stat = lstatSync(full);
    const path = relative(root, full);
    const mode = (stat.mode & 0o777).toString(8);
    if (stat.isSymbolicLink()) tree[path] = `link to ${readlinkSync(full)}`;
    else if (stat.isDirectory()) {
      tree[`${path}/`] = `directory ${mode}`;
      Object.assign(tree, readTree(full, root, names));
    } else {
      const id = `${stat.dev}:${stat.ino}`;
      const first = names.get(id) ?? path;
      if (stat.nlink > 1) names.set(id, first);
      const sameFile = stat.nlink > 1 ? `${NAME_OF}${first}` : '';
      tree[path] = `file ${mode} ${readFileSync(full).toString('hex')}${sameFile}`;
    }
  }
  return tree;
}

const WHAT = { stopped: 'The step', paths: 'paths of the test' };

describe('WriteJournal (follow-up of #818)', () => {
  let dir: string;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(os.tmpdir(), 'oagen-journal-'));
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('a file', () => {
    it('removes a file that the step added', async () => {
      const journal = new WriteJournal();
      const before = readTree(dir);

      await diskOf(journal).writeFile(join(dir, 'added.ts'), 'new\n');
      expect(readTree(dir)).not.toEqual(before);

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
      expect(warn).not.toHaveBeenCalled();
    });

    it('gives a changed file its bytes and its permission bits', async () => {
      // Bytes that are not UTF-8: the journal keeps bytes, not text.
      const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x0a]);
      writeFileSync(join(dir, 'changed.bin'), bytes);
      chmodSync(join(dir, 'changed.bin'), 0o750);
      const journal = new WriteJournal();
      const before = readTree(dir);

      await diskOf(journal).writeFile(join(dir, 'changed.bin'), 'new\n');
      chmodSync(join(dir, 'changed.bin'), 0o600);

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
      expect(readFileSync(join(dir, 'changed.bin')).equals(bytes)).toBe(true);
      expect(statSync(join(dir, 'changed.bin')).mode & 0o777).toBe(0o750);
    });

    it('brings back a file that the step removed', async () => {
      writeFileSync(join(dir, 'removed.ts'), 'old\n');
      const journal = new WriteJournal();
      const before = readTree(dir);

      await diskOf(journal).unlink(join(dir, 'removed.ts'));
      expect(existsSync(join(dir, 'removed.ts'))).toBe(false);

      journal.restore(WHAT);
      expect(readTree(dir)).toEqual(before);
    });

    it('keeps the state before the first of two writes to one path', async () => {
      writeFileSync(join(dir, 'twice.ts'), 'old\n');
      const journal = new WriteJournal();
      const disk = diskOf(journal);

      await disk.writeFile(join(dir, 'twice.ts'), 'first\n');
      // Another spelling of the same path.
      await disk.writeFile(join(dir, 'x', '..', 'twice.ts'), 'second\n');
      expect(journal.size).toBe(1);

      journal.restore(WHAT);
      expect(readFileSync(join(dir, 'twice.ts'), 'utf-8')).toBe('old\n');
    });

    it('does not write a file that holds its bytes', () => {
      const file = join(dir, 'same.ts');
      writeFileSync(file, 'old\n');
      const then = new Date('2020-01-01T00:00:00Z');
      utimesSync(file, then, then);
      const journal = new WriteJournal();

      // The step kept the path, and it did not change it.
      expect(journal.keep(file)).toBe(true);

      journal.restore(WHAT);
      expect(statSync(file).mtime).toEqual(then);
    });

    it('writes a file whose bytes are the same and whose permission bits changed', () => {
      const file = join(dir, 'mode.ts');
      writeFileSync(file, 'old\n');
      chmodSync(file, 0o644);
      const journal = new WriteJournal();
      journal.keep(file);

      chmodSync(file, 0o600);

      journal.restore(WHAT);
      expect(statSync(file).mode & 0o777).toBe(0o644);
    });

    it('drops a record that the caller forgets', () => {
      const file = join(dir, 'kept.ts');
      writeFileSync(file, 'old\n');
      const journal = new WriteJournal();
      journal.keep(file);
      expect(journal.size).toBe(1);

      // The caller could not change the path, so the journal has nothing to put back.
      journal.forget(file);
      expect(journal.size).toBe(0);
      writeFileSync(file, 'the change of another step\n');

      journal.restore(WHAT);
      expect(readFileSync(file, 'utf-8')).toBe('the change of another step\n');
    });
  });

  describe('a directory', () => {
    it('removes each directory that the step made', async () => {
      mkdirSync(join(dir, 'there'));
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      await disk.mkdir(join(dir, 'there', 'a', 'b'));
      await disk.writeFile(join(dir, 'there', 'a', 'b', 'one.ts'), '1\n');
      await disk.mkdir(join(dir, 'there', 'a', 'c'));
      await disk.writeFile(join(dir, 'there', 'a', 'c', 'two.ts'), '2\n');
      await disk.mkdir(join(dir, 'other', 'deep'));

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });

    it('keeps a directory of the step that holds a file of another program, and names it', async () => {
      const journal = new WriteJournal();
      const disk = diskOf(journal);

      await disk.mkdir(join(dir, 'made', 'deep'));
      await disk.writeFile(join(dir, 'made', 'deep', 'added.ts'), 'new\n');
      // A file that the journal has no record for.
      writeFileSync(join(dir, 'made', 'cache.bin'), 'not from this step\n');

      expect(journal.restore(WHAT)).toEqual([join(dir, 'made')]);
      // The file of the step is gone, and the directory that held only that file.
      expect(readTree(dir)).toEqual({
        'made/': expect.stringMatching(/^directory /),
        'made/cache.bin': `file ${(statSync(join(dir, 'made', 'cache.bin')).mode & 0o777).toString(8)} ${Buffer.from('not from this step\n').toString('hex')}`,
      });
      expect(warn.mock.calls).toEqual([
        [
          `[oagen] The step stopped, and 1 of the 3 paths of the test could not be written back:\n  ${join(dir, 'made')}`,
        ],
      ]);
    });

    it('brings back a directory that the step removed, with its permission bits', async () => {
      mkdirSync(join(dir, 'old', 'deep'), { recursive: true });
      chmodSync(join(dir, 'old'), 0o700);
      writeFileSync(join(dir, 'old', 'deep', 'stale.ts'), 'old\n');
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      await disk.unlink(join(dir, 'old', 'deep', 'stale.ts'));
      await disk.rmdir(join(dir, 'old', 'deep'));
      await disk.rmdir(join(dir, 'old'));
      expect(readTree(dir)).toEqual({});

      journal.restore(WHAT);
      expect(readTree(dir)).toEqual(before);
      expect(statSync(join(dir, 'old')).mode & 0o777).toBe(0o700);
    });

    it('records nothing for a directory below a file', async () => {
      writeFileSync(join(dir, 'README.md'), '# Hand-written\n');
      const journal = new WriteJournal();
      const before = readTree(dir);

      await expect(diskOf(journal).mkdir(join(dir, 'README.md', 'below'))).rejects.toThrow(/ENOTDIR|EEXIST/);

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });
  });

  describe('a symbolic link', () => {
    it('puts back the file that the link names after a write through the link', async () => {
      mkdirSync(join(dir, 'real'));
      writeFileSync(join(dir, 'real', 'shared.txt'), 'old\n');
      symlinkSync(join('real', 'shared.txt'), join(dir, 'link.txt'));
      const journal = new WriteJournal();
      const before = readTree(dir);

      await diskOf(journal).writeFile(join(dir, 'link.txt'), 'new\n');
      expect(readFileSync(join(dir, 'real', 'shared.txt'), 'utf-8')).toBe('new\n');
      // The link, and the path that it names.
      expect(journal.size).toBe(2);

      journal.restore(WHAT);
      expect(readTree(dir)).toEqual(before);
    });

    it('removes the file that a write made through a link that named no file', async () => {
      mkdirSync(join(dir, 'real'));
      symlinkSync(join('real', 'missing.txt'), join(dir, 'link.txt'));
      const journal = new WriteJournal();
      const before = readTree(dir);

      await diskOf(journal).writeFile(join(dir, 'link.txt'), 'new\n');
      expect(readFileSync(join(dir, 'real', 'missing.txt'), 'utf-8')).toBe('new\n');

      journal.restore(WHAT);
      expect(readTree(dir)).toEqual(before);
    });

    it('makes the link again after the step removed it, and leaves the file that it names', async () => {
      writeFileSync(join(dir, 'kept.ts'), 'old\n');
      symlinkSync('kept.ts', join(dir, 'link.ts'));
      const journal = new WriteJournal();
      const before = readTree(dir);

      await diskOf(journal).unlink(join(dir, 'link.ts'));
      // A removal changes the link only.
      expect(journal.size).toBe(1);

      journal.restore(WHAT);
      expect(readTree(dir)).toEqual(before);
    });

    it('puts back the file that a link names after the step renamed the link and wrote through its new name', async () => {
      // The journal kept the new name before the rename, when nothing was
      // there. The write must follow the link that is there now.
      mkdirSync(join(dir, 'real'));
      writeFileSync(join(dir, 'real', 'shared.txt'), 'old\n');
      symlinkSync(join('real', 'shared.txt'), join(dir, 'AuthMfa.ts'));
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      await disk.rename(join(dir, 'AuthMfa.ts'), join(dir, '.oagen-case-1-AuthMFA.ts'));
      await disk.rename(join(dir, '.oagen-case-1-AuthMFA.ts'), join(dir, 'AuthMFA.ts'));
      await disk.writeFile(join(dir, 'AuthMFA.ts'), 'new\n');
      expect(readFileSync(join(dir, 'real', 'shared.txt'), 'utf-8')).toBe('new\n');

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });

    it('follows a link from the directory that holds it, not from the path that the caller gave', async () => {
      // `via` is a link to `real/deep`. The text of `real/deep/link.txt` is
      // relative to `real/deep`, so it names `real/shared.txt`.
      mkdirSync(join(dir, 'real', 'deep'), { recursive: true });
      writeFileSync(join(dir, 'real', 'shared.txt'), 'old\n');
      symlinkSync(join('..', 'shared.txt'), join(dir, 'real', 'deep', 'link.txt'));
      symlinkSync(join('real', 'deep'), join(dir, 'via'));
      const journal = new WriteJournal();
      const before = readTree(dir);

      await diskOf(journal).writeFile(join(dir, 'via', 'link.txt'), 'new\n');
      expect(readFileSync(join(dir, 'real', 'shared.txt'), 'utf-8')).toBe('new\n');

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });

    describe('a `..` after a link to a directory', () => {
      // `sdk/alias` is a link to `external/sub`. The disk follows the link
      // before it reads the `..`, so `sdk/alias/..` is `external`, and
      // `sdk/alias/../hand.txt` is `external/hand.txt`. `sdk/hand.txt` is
      // another file: the path that `path.resolve` gives.
      beforeEach(() => {
        mkdirSync(join(dir, 'sdk'));
        mkdirSync(join(dir, 'external', 'sub'), { recursive: true });
        writeFileSync(join(dir, 'external', 'hand.txt'), 'old\n');
        writeFileSync(join(dir, 'sdk', 'hand.txt'), 'beside\n');
        symlinkSync(join('..', 'external', 'sub'), join(dir, 'sdk', 'alias'));
      });

      it('puts back the file that the text of a link names', async () => {
        // `join` removes the `..`, so the text is written in full.
        symlinkSync('alias/../hand.txt', join(dir, 'sdk', 'link.txt'));
        const journal = new WriteJournal();
        const before = readTree(dir);

        await diskOf(journal).writeFile(join(dir, 'sdk', 'link.txt'), 'new\n');
        expect(readFileSync(join(dir, 'external', 'hand.txt'), 'utf-8')).toBe('new\n');
        expect(readFileSync(join(dir, 'sdk', 'hand.txt'), 'utf-8')).toBe('beside\n');
        // The link, and the path that it names.
        expect(journal.size).toBe(2);

        expect(journal.restore(WHAT)).toEqual([]);
        expect(readTree(dir)).toEqual(before);
      });

      it('puts back the file that the text of a link names through a second link', async () => {
        // `sdk/first.txt` names `external/second.txt`, and that link names `external/hand.txt`.
        symlinkSync('sub/../hand.txt', join(dir, 'external', 'second.txt'));
        symlinkSync('alias/../second.txt', join(dir, 'sdk', 'first.txt'));
        const journal = new WriteJournal();
        const before = readTree(dir);

        await diskOf(journal).writeFile(join(dir, 'sdk', 'first.txt'), 'new\n');
        expect(readFileSync(join(dir, 'external', 'hand.txt'), 'utf-8')).toBe('new\n');
        expect(journal.size).toBe(3);

        expect(journal.restore(WHAT)).toEqual([]);
        expect(readTree(dir)).toEqual(before);
      });

      it('puts back the file that the path of a write names', async () => {
        const journal = new WriteJournal();
        const before = readTree(dir);

        await diskOf(journal).writeFile(`${join(dir, 'sdk', 'alias')}/../hand.txt`, 'new\n');
        expect(readFileSync(join(dir, 'external', 'hand.txt'), 'utf-8')).toBe('new\n');
        expect(readFileSync(join(dir, 'sdk', 'hand.txt'), 'utf-8')).toBe('beside\n');
        expect(journal.size).toBe(1);

        expect(journal.restore(WHAT)).toEqual([]);
        expect(readTree(dir)).toEqual(before);
      });

      it('removes the file and the directory that the step made at such a path', async () => {
        const journal = new WriteJournal();
        const disk = diskOf(journal);
        const before = readTree(dir);

        await disk.mkdir(`${join(dir, 'sdk', 'alias')}/../made/deep`);
        await disk.writeFile(`${join(dir, 'sdk', 'alias')}/../made/deep/new.txt`, 'new\n');
        expect(readFileSync(join(dir, 'external', 'made', 'deep', 'new.txt'), 'utf-8')).toBe('new\n');
        expect(existsSync(join(dir, 'sdk', 'made'))).toBe(false);

        expect(journal.restore(WHAT)).toEqual([]);
        expect(readTree(dir)).toEqual(before);
      });

      it('keeps one record for the two spellings of one path', async () => {
        const journal = new WriteJournal();
        const disk = diskOf(journal);
        const before = readTree(dir);

        await disk.writeFile(`${join(dir, 'sdk', 'alias')}/../hand.txt`, 'first\n');
        await disk.writeFile(join(dir, 'external', 'hand.txt'), 'second\n');
        expect(journal.size).toBe(1);

        expect(journal.restore(WHAT)).toEqual([]);
        expect(readTree(dir)).toEqual(before);
      });

      it('reads a `..` after a name that is not there as `path.resolve` does', async () => {
        // The disk gives an error for such a path, so the write changes nothing.
        symlinkSync('missing/../hand.txt', join(dir, 'sdk', 'link.txt'));
        const journal = new WriteJournal();
        const before = readTree(dir);

        await expect(diskOf(journal).writeFile(join(dir, 'sdk', 'link.txt'), 'new\n')).rejects.toThrow(/ENOENT/);

        expect(journal.restore(WHAT)).toEqual([]);
        expect(readTree(dir)).toEqual(before);
      });
    });

    it('stops at a link that names itself', async () => {
      symlinkSync('b.txt', join(dir, 'a.txt'));
      symlinkSync('a.txt', join(dir, 'b.txt'));
      const journal = new WriteJournal();
      const before = readTree(dir);

      await expect(diskOf(journal).writeFile(join(dir, 'a.txt'), 'new\n')).rejects.toThrow(/ELOOP/);

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });
  });

  describe('a file with two names', () => {
    // Two hard links: `a.ts` and `b.ts` are names of one file.
    const twoNames = (): void => {
      writeFileSync(join(dir, 'a.ts'), 'old\n');
      linkSync(join(dir, 'a.ts'), join(dir, 'b.ts'));
    };

    it('puts the two names back after a write through one name and the removal of the other', async () => {
      twoNames();
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);
      expect(before['b.ts']).toBe(`file 644 ${Buffer.from('old\n').toString('hex')}${NAME_OF}a.ts`);

      // The write changes the bytes of the two names. The journal reads
      // `b.ts` after that, before the removal.
      await disk.writeFile(join(dir, 'a.ts'), 'new\n');
      expect(readFileSync(join(dir, 'b.ts'), 'utf-8')).toBe('new\n');
      await disk.unlink(join(dir, 'b.ts'));

      // Before: `b.ts` came back as a file of its own with the new bytes.
      expect(journal.restore(WHAT)).toEqual([]);
      expect(readFileSync(join(dir, 'b.ts'), 'utf-8')).toBe('old\n');
      expect(readTree(dir)).toEqual(before);
    });

    it('puts the two names back after the removal of the two', async () => {
      twoNames();
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      await disk.unlink(join(dir, 'a.ts'));
      await disk.unlink(join(dir, 'b.ts'));
      await disk.writeFile(join(dir, 'a.ts'), 'a file of its own\n');

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });

    it('puts back the bytes of the two names after a write through one name', async () => {
      twoNames();
      const journal = new WriteJournal();
      const before = readTree(dir);

      await diskOf(journal).writeFile(join(dir, 'b.ts'), 'new\n');
      // The journal has a record for `b.ts` only.
      expect(journal.size).toBe(1);

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });

    it('does not write into a file with two names that a rename of the step put at the path', async () => {
      twoNames();
      writeFileSync(join(dir, 'z.ts'), 'old z\n');
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      // `z.ts` is a name of the file of `a.ts` and `b.ts` now. `a.ts` holds a file of its own.
      await disk.rename(join(dir, 'a.ts'), join(dir, 'z.ts'));
      await disk.writeFile(join(dir, 'a.ts'), 'a file of its own\n');
      await disk.writeFile(join(dir, 'b.ts'), 'new\n');

      // Before: the write-back of `z.ts` went into the file of `b.ts`.
      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });

    it('names a removed name that it cannot make a name of the file again', async () => {
      // The journal has no record for `a.ts`, so it cannot find that name.
      // `b.ts` comes back with its bytes as a file of its own.
      twoNames();
      const journal = new WriteJournal();

      await diskOf(journal).unlink(join(dir, 'b.ts'));

      expect(journal.restore(WHAT)).toEqual([join(dir, 'b.ts')]);
      const bytes = Buffer.from('old\n').toString('hex');
      expect(readTree(dir)).toEqual({ 'a.ts': `file 644 ${bytes}`, 'b.ts': `file 644 ${bytes}` });
      expect(warn.mock.calls).toEqual([
        [
          `[oagen] The step stopped, and 1 of the 1 paths of the test could not be written back:\n  ${join(dir, 'b.ts')}`,
        ],
      ]);
    });

    it('keeps a name without a record a name of the file when a path with a record still holds the file', async () => {
      // Three names. The step writes through `a.ts`, and it removes `b.ts`.
      twoNames();
      linkSync(join(dir, 'a.ts'), join(dir, 'c.ts'));
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      await disk.writeFile(join(dir, 'a.ts'), 'new\n');
      await disk.unlink(join(dir, 'b.ts'));

      // `c.ts` has no record. It has its bytes again, and the three paths are names of one file.
      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });
  });

  describe('a rename', () => {
    it('renames back, and gives the file the bytes from before the rename', async () => {
      // The case repair of the writer: the old name, a temporary name, the new name.
      mkdirSync(join(dir, 'models'));
      writeFileSync(join(dir, 'models', 'AuthMfa.ts'), 'old\n');
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      await disk.rename(join(dir, 'models', 'AuthMfa.ts'), join(dir, 'models', '.oagen-case-1-AuthMFA.ts'));
      await disk.rename(join(dir, 'models', '.oagen-case-1-AuthMFA.ts'), join(dir, 'models', 'AuthMFA.ts'));
      await disk.writeFile(join(dir, 'models', 'AuthMFA.ts'), 'new\n');
      expect(readdirSync(join(dir, 'models'))).toEqual(['AuthMFA.ts']);

      expect(journal.restore(WHAT)).toEqual([]);
      // The name on the disk is the old one, on a disk that ignores the case of a letter too.
      expect(readdirSync(join(dir, 'models'))).toEqual(['AuthMfa.ts']);
      expect(readTree(dir)).toEqual(before);
    });
  });

  describe('changes that follow one another', () => {
    it('removes a directory that the step made when a path below it has an earlier record', async () => {
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      // The write stops, because the directory is not there. The journal has a record for the path.
      await expect(disk.writeFile(join(dir, 'made', 'x.ts'), 'new\n')).rejects.toThrow(/ENOENT/);
      await disk.mkdir(join(dir, 'made'));
      await disk.writeFile(join(dir, 'made', 'x.ts'), 'new\n');

      // The record of the file comes before the record of the directory.
      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });

    it('removes a directory that the step made below a directory that it removed before', async () => {
      mkdirSync(join(dir, 'old'));
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      await disk.rmdir(join(dir, 'old'));
      await disk.mkdir(join(dir, 'old', 'below', 'deep'));

      // `old` has a record already, so each directory below it needs its own.
      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });

    it('makes a directory again when the step removed it and wrote a file at its path', async () => {
      mkdirSync(join(dir, 'old'));
      chmodSync(join(dir, 'old'), 0o700);
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      await disk.rmdir(join(dir, 'old'));
      await disk.writeFile(join(dir, 'old'), 'a file now\n');

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });

    it('puts a file back where a rename of the step put a link', async () => {
      mkdirSync(join(dir, 'real'));
      writeFileSync(join(dir, 'x.ts'), 'old\n');
      symlinkSync('real', join(dir, 'link'));
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      // The link takes the place of the file. A write to `x.ts` then goes through the link.
      await disk.rename(join(dir, 'link'), join(dir, 'x.ts'));
      await disk.writeFile(join(dir, 'link'), 'a file where the link was\n');

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });

    it('renames back only what the step moved to the name', async () => {
      writeFileSync(join(dir, 'b.ts'), 'old b\n');
      writeFileSync(join(dir, 'z.ts'), 'old z\n');
      symlinkSync('b.ts', join(dir, 'x.ts'));
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      // Two renames to one name: the second puts the link over the file of the first.
      await disk.rename(join(dir, 'z.ts'), join(dir, 'm.ts'));
      await disk.rename(join(dir, 'x.ts'), join(dir, 'm.ts'));
      await disk.writeFile(join(dir, 'x.ts'), 'a file where the link was\n');

      // Before: the link went to the name `z.ts`, and the write-back of `z.ts` went through it to `b.ts`.
      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });

    it('keeps the path that the disk has for a record, not a path through a link that the step moves', async () => {
      mkdirSync(join(dir, 'd', 'e'), { recursive: true });
      symlinkSync(join('d', 'e'), join(dir, 'f'));
      const journal = new WriteJournal();
      const before = readTree(dir);

      // `f/l3` is `d/e/l3`. After the rename, `f` is not there, and `f/l3` names nothing.
      await diskOf(journal).rename(join(dir, 'f'), join(dir, 'f', 'l3'));
      expect(readlinkSync(join(dir, 'd', 'e', 'l3'))).toBe(join('d', 'e'));

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readTree(dir)).toEqual(before);
    });

    it('gives a path the letter case that the disk had for it', async () => {
      // On a disk that ignores the case of a letter, `pet.ts` names `Pet.ts`.
      // On a disk that does not, the two calls change nothing.
      writeFileSync(join(dir, 'Pet.ts'), 'old\n');
      mkdirSync(join(dir, 'Models'));
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      await disk.unlink(join(dir, 'pet.ts')).catch(() => {});
      await disk.rmdir(join(dir, 'models')).catch(() => {});

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readdirSync(dir).sort()).toEqual(['Models', 'Pet.ts']);
      expect(readTree(dir)).toEqual(before);
    });

    it('gives a file its name again after a rename that changes only the case of a letter', async () => {
      writeFileSync(join(dir, 'Pet.ts'), 'old\n');
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      const before = readTree(dir);

      await disk.rename(join(dir, 'Pet.ts'), join(dir, 'PET.ts'));
      await disk.writeFile(join(dir, 'PET.ts'), 'new\n');
      expect(readdirSync(dir)).toEqual(['PET.ts']);

      expect(journal.restore(WHAT)).toEqual([]);
      expect(readdirSync(dir)).toEqual(['Pet.ts']);
      expect(readTree(dir)).toEqual(before);
    });

    it('puts each path back after a random list of changes (300 lists)', async () => {
      // The oracle of the journal: for a tree of files, directories,
      // symbolic links and hard links, and a list of changes through
      // `diskOf`, `restore` gives the tree from before the list. A change can stop with an error, as a
      // write of the engine does. The lists come from a generator with a
      // fixed start, so each run of this test makes the same lists.
      let state = 20261206;
      const random = (): number => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0x100000000;
      };
      const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
      // Some names differ only in the case of a letter, and some paths go through a link.
      const names = [
        'a.ts',
        'A.ts',
        'b.ts',
        'd/x.ts',
        'd/X.ts',
        'd/e/z.ts',
        'f/y.ts',
        'l1',
        'l2',
        'f/l3',
        'dl/x.ts',
        'new/n.ts',
        'new/deep/m.ts',
      ];
      const directories = ['d', 'd/e', 'f', 'dl'];
      const linkTexts = ['a.ts', 'b.ts', 'd/x.ts', 'missing.ts', 'd', 'd/e', 'l1', '../a.ts', '../d/x.ts', 'e/z.ts'];
      const lstatOrNull = (file: string) => {
        try {
          return lstatSync(file);
        } catch {
          return null;
        }
      };

      let withWarning = 0;
      for (let list = 0; list < 300; list++) {
        const root = join(dir, `tree-${list}`);
        mkdirSync(root);
        const add = (name: string, make: (full: string) => void): void => {
          const full = join(root, name);
          try {
            mkdirSync(dirname(full), { recursive: true });
            if (!lstatOrNull(full)) make(full);
          } catch {
            // The path is below a file or a link: leave it.
          }
        };
        for (const name of directories) {
          const kind = random();
          if (kind < 0.4) add(name, (full) => mkdirSync(full));
          else if (kind < 0.6) add(name, (full) => symlinkSync(pick(linkTexts), full));
        }
        for (const name of names) {
          const kind = random();
          if (kind < 0.4) {
            add(name, (full) => {
              writeFileSync(full, `old ${name} ${list}\n`);
              chmodSync(full, pick([0o644, 0o755, 0o600]));
            });
          } else if (kind < 0.5) {
            // A second name of a file that is there (a hard link).
            add(name, (full) => {
              const other = join(root, pick(names));
              if (lstatOrNull(other)?.isFile()) linkSync(other, full);
            });
          } else if (kind < 0.62) add(name, (full) => symlinkSync(pick(linkTexts), full));
        }
        const before = readTree(root);
        // The engine makes no directory where a file or a link was.
        const heldNoDirectory = (file: string): boolean => {
          for (let current = file; current !== root; current = dirname(current)) {
            const path = relative(root, current).toLowerCase();
            if (Object.keys(before).some((key) => key.toLowerCase() === path)) return true;
          }
          return false;
        };

        const journal = new WriteJournal();
        const disk = diskOf(journal);
        const changes: string[] = [];
        const attempt = async (text: string, change: () => Promise<void>): Promise<void> => {
          changes.push(text);
          await change().catch(() => {});
        };
        const steps = 1 + Math.floor(random() * 10);
        for (let step = 0; step < steps; step++) {
          const p = join(root, pick([...names, ...directories]));
          const q = join(root, pick(names));
          const kind = random();
          if (kind < 0.4) await attempt(`write ${relative(root, p)}`, () => disk.writeFile(p, `new ${step}\n`));
          else if (kind < 0.55) {
            if (!heldNoDirectory(dirname(p)))
              await attempt(`mkdir ${relative(root, dirname(p))}`, () => disk.mkdir(dirname(p)));
          } else if (kind < 0.7) await attempt(`unlink ${relative(root, p)}`, () => disk.unlink(p));
          else if (kind < 0.8) await attempt(`rmdir ${relative(root, p)}`, () => disk.rmdir(p));
          else if (p !== q && lstatOrNull(p) && !lstatOrNull(p)?.isDirectory()) {
            // A rename of a file or a link: direct, or through a temporary name as the case repair of the writer.
            if (random() < 0.5)
              await attempt(`rename ${relative(root, p)} to ${relative(root, q)}`, () => disk.rename(p, q));
            else {
              const temp = join(dirname(q), `.oagen-case-${step}-temp`);
              await attempt(`rename ${relative(root, p)} to a temporary name`, () => disk.rename(p, temp));
              await attempt(`rename the temporary name to ${relative(root, q)}`, () => disk.rename(temp, q));
            }
          }
        }

        const lost = journal.restore(WHAT);
        const after = readTree(root);
        // `restore` names a path only for a file with a name that the journal
        // has no record for, when the step removed each name that it knows.
        // The names of such a file are out of the comparison.
        const fileOf = (entry: string | undefined): string | undefined => entry?.split(NAME_OF)[1];
        const entryBefore = (file: string): string | undefined => {
          // The path can go through a link, and its letter case can differ from the name on the disk.
          const path = relative(realpathSync(root), join(realpathSync(dirname(file)), basename(file)));
          return before[path] ?? Object.entries(before).find(([key]) => key.toLowerCase() === path.toLowerCase())?.[1];
        };
        const named = lost.map((file) => fileOf(entryBefore(file)));
        const others = (tree: Tree): Tree =>
          Object.fromEntries(Object.entries(tree).filter(([path]) => !named.includes(fileOf(before[path]) ?? path)));
        expect({ list, changes, named, tree: others(after) }).toEqual({
          list,
          changes,
          named: named.map((file) => file ?? 'a name of a file with two names'),
          tree: others(before),
        });
        if (lost.length > 0) withWarning++;
        else expect({ list, changes, tree: after }).toEqual({ list, changes, tree: before });
      }
      expect(warn.mock.calls).toHaveLength(withWarning);
      // The lists are not all of one kind.
      expect(withWarning).toBeLessThan(60);
    });
  });

  describe('restore', () => {
    it('puts the other paths back when one path cannot be put back, and names that path', async () => {
      writeFileSync(join(dir, 'a.ts'), 'old a\n');
      writeFileSync(join(dir, 'b.ts'), 'old b\n');
      writeFileSync(join(dir, 'c.ts'), 'old c\n');
      const journal = new WriteJournal();
      const disk = diskOf(journal);
      for (const name of ['a.ts', 'b.ts', 'c.ts']) await disk.writeFile(join(dir, name), 'new\n');
      // The path of `b.ts` is a directory by then.
      rmSync(join(dir, 'b.ts'));
      mkdirSync(join(dir, 'b.ts'));

      expect(journal.restore(WHAT)).toEqual([join(dir, 'b.ts')]);

      expect(readFileSync(join(dir, 'a.ts'), 'utf-8')).toBe('old a\n');
      expect(readFileSync(join(dir, 'c.ts'), 'utf-8')).toBe('old c\n');
      expect(warn.mock.calls).toEqual([
        [
          `[oagen] The step stopped, and 1 of the 3 paths of the test could not be written back:\n  ${join(dir, 'b.ts')}`,
        ],
      ]);
    });

    it('does not throw, and puts the other paths back, when it cannot look at a path', async () => {
      // An administrator can look at each path, so this case does not occur for that user.
      if (process.getuid?.() === 0 || process.platform === 'win32') return;
      // Two names of one file, and one of them is in a directory that the
      // journal cannot look into at the time of `restore`.
      mkdirSync(join(dir, 'locked'));
      writeFileSync(join(dir, 'locked', 'a.ts'), 'old\n');
      linkSync(join(dir, 'locked', 'a.ts'), join(dir, 'b.ts'));
      writeFileSync(join(dir, 'c.ts'), 'old c\n');
      const journal = new WriteJournal();
      const disk = diskOf(journal);

      await disk.unlink(join(dir, 'locked', 'a.ts'));
      await disk.writeFile(join(dir, 'b.ts'), 'new\n');
      await disk.writeFile(join(dir, 'c.ts'), 'new\n');
      await disk.mkdir(join(dir, 'made', 'deep'));
      await disk.writeFile(join(dir, 'made', 'deep', 'added.ts'), 'new\n');
      chmodSync(join(dir, 'locked'), 0o000);

      let lost: string[] = [];
      try {
        // Before: `restore` threw `EACCES` here. The caller then lost the error of its step.
        lost = journal.restore(WHAT);
      } finally {
        chmodSync(join(dir, 'locked'), 0o755);
      }

      expect(lost).toEqual([join(dir, 'locked', 'a.ts')]);
      // Each other path is back, and the directories that the step made are gone.
      expect(readFileSync(join(dir, 'b.ts'), 'utf-8')).toBe('old\n');
      expect(readFileSync(join(dir, 'c.ts'), 'utf-8')).toBe('old c\n');
      expect(existsSync(join(dir, 'made'))).toBe(false);
      expect(warn.mock.calls).toEqual([
        [
          `[oagen] The step stopped, and 1 of the 6 paths of the test could not be written back:\n  ${join(dir, 'locked', 'a.ts')}`,
        ],
      ]);
    });

    it('gives a step the error of its own change when the journal cannot look at the path', async () => {
      if (process.getuid?.() === 0 || process.platform === 'win32') return;
      mkdirSync(join(dir, 'locked'));
      writeFileSync(join(dir, 'locked', 'a.ts'), 'old\n');
      chmodSync(join(dir, 'locked'), 0o000);
      const journal = new WriteJournal();
      const disk = diskOf(journal);

      try {
        // Each call of the journal comes back, and the change stops with its own error.
        expect(journal.keep(join(dir, 'locked', 'a.ts'))).toBe(true);
        await expect(disk.writeFile(join(dir, 'locked', 'a.ts'), 'new\n')).rejects.toThrow(/EACCES/);
        await expect(disk.unlink(join(dir, 'locked', 'a.ts'))).rejects.toThrow(/EACCES/);
        await expect(disk.mkdir(join(dir, 'locked', 'below'))).rejects.toThrow(/EACCES/);
        await expect(disk.rename(join(dir, 'locked', 'a.ts'), join(dir, 'b.ts'))).rejects.toThrow(/EACCES/);
        expect(journal.restore(WHAT)).toEqual([]);
      } finally {
        chmodSync(join(dir, 'locked'), 0o755);
      }
      expect(readFileSync(join(dir, 'locked', 'a.ts'), 'utf-8')).toBe('old\n');
      expect(warn).not.toHaveBeenCalled();
    });

    it('empties the journal', async () => {
      writeFileSync(join(dir, 'a.ts'), 'old\n');
      const journal = new WriteJournal();
      await diskOf(journal).writeFile(join(dir, 'a.ts'), 'new\n');

      journal.restore(WHAT);
      expect(journal.size).toBe(0);
      // A second call has no record: it does not write the old bytes again.
      writeFileSync(join(dir, 'a.ts'), 'the change of a later step\n');
      expect(journal.restore(WHAT)).toEqual([]);
      expect(readFileSync(join(dir, 'a.ts'), 'utf-8')).toBe('the change of a later step\n');
    });

    it('names a file whose bytes the journal could not read', async () => {
      // An administrator can read each file, so this case does not occur for that user.
      if (process.getuid?.() === 0 || process.platform === 'win32') return;
      const file = join(dir, 'write-only.ts');
      writeFileSync(file, 'old\n');
      chmodSync(file, 0o200);
      const journal = new WriteJournal();

      // `keep` tells the caller that it has no bytes.
      expect(journal.keep(file)).toBe(false);
      // The write step does not stop for that: the write is as before.
      await diskOf(journal).writeFile(file, 'new\n');

      expect(journal.restore(WHAT)).toEqual([file]);
      expect(warn.mock.calls).toEqual([
        [`[oagen] The step stopped, and 1 of the 1 paths of the test could not be written back:\n  ${file}`],
      ]);
    });
  });

  describe('diskOf', () => {
    it('makes the same changes without a journal', async () => {
      const disk = diskOf();
      await disk.mkdir(join(dir, 'a', 'b'));
      await disk.writeFile(join(dir, 'a', 'b', 'one.ts'), '1\n');
      await disk.rename(join(dir, 'a', 'b', 'one.ts'), join(dir, 'a', 'b', 'two.ts'));
      await disk.mkdir(join(dir, 'empty'));
      await disk.rmdir(join(dir, 'empty'));
      await disk.writeFile(join(dir, 'gone.ts'), 'x\n');
      await disk.unlink(join(dir, 'gone.ts'));

      expect(Object.keys(readTree(dir))).toEqual(['a/', 'a/b/', 'a/b/two.ts']);
      expect(readFileSync(join(dir, 'a', 'b', 'two.ts'), 'utf-8')).toBe('1\n');
    });

    it('is the one place of the engine that changes the disk', () => {
      // Each function of the write step changes the disk through `diskOf`.
      // Then no change can miss the journal of the run. This test reads the
      // sources of `src/engine/` for a call of a function that changes the
      // disk. Such a call is permitted on `disk`, and in `write-journal.ts`.
      const engine = fileURLToPath(new URL('../../src/engine', import.meta.url));
      const change =
        /(\w+\.)?\b(?:writeFile|appendFile|mkdir|mkdtemp|unlink|rm|rmdir|rename|copyFile|cp|chmod|chown|symlink|link|truncate|utimes)(?:Sync)?\(/g;
      const isComment = (line: string): boolean => /^\s*(?:\*|\/\/|\/\*)/.test(line);
      const sources = (folder: string): string[] =>
        readdirSync(folder).flatMap((entry) => {
          const full = join(folder, entry);
          if (statSync(full).isDirectory()) return sources(full);
          return entry.endsWith('.ts') ? [full] : [];
        });
      const callsOf = (file: string): string[] =>
        readFileSync(file, 'utf-8')
          .split('\n')
          .filter((line) => !isComment(line))
          .flatMap((line) => [...line.matchAll(change)])
          .map((match) => match[0]);

      const files = sources(engine);
      // The merge adapters are below `src/engine/` too.
      expect(files.map((file) => relative(engine, file))).toContain(join('merge-adapters', 'index.ts'));
      const direct = files
        .filter((file) => relative(engine, file) !== 'write-journal.ts')
        .flatMap((file) =>
          callsOf(file)
            .filter((call) => !call.startsWith('disk.'))
            .map((call) => `${relative(engine, file)}: ${call}`),
        );
      expect(direct).toEqual([]);
      // The test finds the calls: the writer, the manifest and the target pass have them on `disk`.
      const onDisk = files.filter((file) => callsOf(file).some((call) => call.startsWith('disk.')));
      expect(onDisk.map((file) => relative(engine, file)).sort()).toEqual(['integrate.ts', 'manifest.ts', 'writer.ts']);
      expect(
        callsOf(join(engine, 'write-journal.ts'))
          .filter((call) => call.startsWith('fs.'))
          .sort(),
      ).toEqual(['fs.mkdir(', 'fs.rename(', 'fs.rmdir(', 'fs.unlink(', 'fs.writeFile(']);
    });
  });
});
