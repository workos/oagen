import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diskOf, WriteJournal } from '../../src/engine/write-journal.js';

// Follow-up of #818. A step that changes files keeps in a `WriteJournal`
// what each path holds before the first change of it. When the step stops,
// `restore` puts each path back. The write step of `generate` and the
// overlay retry of `verify` use the same journal.

type Tree = Record<string, string>;

/** Each path below `dir`: a file with its mode and its bytes, a directory with its mode, a link with its text. */
function readTree(dir: string, root = dir): Tree {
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
      Object.assign(tree, readTree(full, root));
    } else tree[path] = `file ${mode} ${readFileSync(full).toString('hex')}`;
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
          `[oagen] The step stopped, and 1 of the 2 paths of the test could not be written back:\n  ${join(dir, 'made')}`,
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
