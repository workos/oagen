import type { Writable } from 'node:stream';

/**
 * Call `done` after `stream` writes all its data.
 *
 * A stream calls the callback of a write only after it completes each earlier
 * write. Thus the callback of an empty write is the signal. The stream also
 * calls it when a write fails.
 */
function afterWrites(stream: Writable, done: () => void): void {
  stream.write('', () => done());
}

/**
 * Exit with `code` after stdout and stderr write all their data.
 *
 * Node writes to a pipe asynchronously, and `process.exit` drops the data
 * that is not yet in the pipe. A report larger than the pipe buffer then
 * arrives cut off, with the exit code of a complete report (#1060). Each exit
 * of the CLI goes through this function, so no command can lose its output.
 *
 * `message` goes to stderr after stdout is empty. Thus the message follows
 * the report when the two streams share one pipe (`2>&1`), as it does in a
 * file.
 *
 * The function does not wait for the event loop to become empty. A timer or
 * a handle that a plugin holds open must not keep the process alive.
 */
export function exitProcess(code: number, message = ''): void {
  // The code stays correct if the event loop becomes empty before the
  // callbacks run.
  process.exitCode = code;
  // A reader can close its end of a pipe before it reads all the data. The
  // stream then emits an error. Without a listener, that error stops the
  // process with exit code 1.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  afterWrites(process.stdout, () => {
    if (message) console.error(message);
    afterWrites(process.stderr, () => process.exit(code));
  });
}
