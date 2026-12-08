import { inlineAllOfBasesSuite } from './inline-allof-bases.suite.js';

// The tests of #755 for OpenAPI 3.0.3, and the tests of the inline merge, which
// read no version. `inline-allof-bases.suite.ts` has the tests.
inlineAllOfBasesSuite(['3.0.3'], { inlineMerge: true });
