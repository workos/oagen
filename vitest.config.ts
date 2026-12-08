import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // Let examples/ resolve @workos/oagen without a workspace link
      '@workos/oagen': resolve(__dirname, 'src/index.ts'),
    },
  },
  test: {
    globals: true,
    include: ['test/**/*.test.ts'],
    // Some CLI tests start the CLI in a real process, and a few parser tests
    // parse large documents; under a loaded machine they pass the default 5 s
    // and time out without hanging. 20 s keeps a real hang visible and stops
    // the reruns.
    testTimeout: 20_000,
    // A teardown hook that removes the temp directory of a CLI test file
    // deletes some thousand files. Under a loaded machine that passes the
    // default 10 s, and the run fails although each test passed. 60 s keeps
    // a real hang visible.
    hookTimeout: 60_000,
  },
});
