import { publicClientOverlaySuite } from './public-client-overlay.suite.js';

// The tests of the compat overlay in a public-client run that run one time for
// each document, for one part of the documents.
// `public-client-overlay.suite.ts` has the tests and the number of parts. It
// reads the part from the name of this file.
publicClientOverlaySuite(import.meta.url);
