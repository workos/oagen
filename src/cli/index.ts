import 'dotenv/config';
import { createProgram } from './run.js';

// The bin entry. `dotenv/config` comes first: it reads the `.env` file before
// the CLI reads the environment. `createProgram` loads the config before
// Commander runs, so user-provided emitters/extractors are registered before
// any command runs. It is async (dynamic import), so we use top-level await.
const program = await createProgram(process.argv);
program.parse();
