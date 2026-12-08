import { inlineAllOfBasesSuite } from './inline-allof-bases.suite.js';

// The tests of #755 for OpenAPI 3.1.0. `inline-allof-bases.suite.ts` has the tests.
inlineAllOfBasesSuite(['3.1.0'], { inlineMerge: false });
