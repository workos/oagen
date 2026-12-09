import { publicClientOverlaySuite } from './public-client-overlay.suite.js';

// The tests of the compat overlay in a public-client run that have a document
// of their own, and the tests through the CLI.
// `public-client-overlay.suite.ts` has the tests. It reads the part from the
// name of this file.
publicClientOverlaySuite(import.meta.url);
