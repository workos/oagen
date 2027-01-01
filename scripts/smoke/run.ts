import { format } from 'node:util';
import { exitProcess } from '../../src/cli/exit.js';
import { CommandError } from '../../src/errors.js';

/**
 * Run `main` of a smoke script, and exit with a failure when `main` rejects.
 *
 * Node writes to a pipe asynchronously, and `process.exit` drops the data
 * that is not yet in the pipe. A report larger than the pipe buffer then
 * arrives cut off (#1060). Thus a script does not call `process.exit` after
 * it prints. It throws, and this function exits through `exitProcess`, which
 * writes all of stdout and then the message to stderr.
 *
 * A `CommandError` has the message and the exit code of a failure that the
 * script knows. An empty message prints nothing: the script printed its
 * report. Each other error is a crash. Its message is `label` and the error,
 * as `console.error(label, error)` prints them, and its exit code is 1.
 *
 * A `main` that resolves gives exit code 0 when the event loop is empty.
 */
export function runScript(main: () => Promise<void>, label: string): void {
  main().catch((error: unknown) => {
    if (error instanceof CommandError) exitProcess(error.exitCode, error.message);
    else exitProcess(1, format(label, error));
  });
}
