import { fstatSync, writeSync } from 'node:fs';

type Output = typeof process.stdout | typeof process.stderr;

function isPipe(fd: number): boolean {
  try {
    return fstatSync(fd).isFIFO();
  } catch {
    return false;
  }
}

/** Tell if no reader holds the pipe of `fd`. An empty write changes no data. */
function readerClosed(fd: number): boolean {
  try {
    writeSync(fd, '');
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPIPE';
  }
}

/**
 * Call `done` after `stream` writes all its data, or when no reader holds
 * its pipe.
 *
 * A stream calls the callback of a write only after it completes each earlier
 * write. Thus the callback of an empty write is the signal. The stream also
 * calls it when a write fails.
 *
 * On macOS, Node can get no event when the reader of a named pipe closes it.
 * The callback then does not come, and the process stays alive. The probe
 * finds that state. While a reader holds the pipe, the probe changes nothing,
 * so a slow reader still gets all the data.
 */
function afterWrites(stream: Output, done: () => void): void {
  let pending = true;
  const probe = isPipe(stream.fd)
    ? setInterval(() => {
        if (readerClosed(stream.fd)) finish();
      }, 100)
    : undefined;
  // The probe alone must not keep the process alive.
  probe?.unref();
  function finish() {
    if (!pending) return;
    pending = false;
    clearInterval(probe);
    done();
  }
  stream.write('', finish);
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
