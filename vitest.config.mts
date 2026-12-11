import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    pool: 'forks',
    // Each test file gets its own module graph. Shared helpers rely on it: the telemetry afterEach
    // in tests/unit/helpers/turnSetup.ts registers in every file that imports it only when the
    // helper is loaded afresh per file; without isolation it would run for the first file alone.
    // scripts/check-test-split refuses a split unless this is true.
    isolate: true,
    // Writes the IPC feature registries (src/generated/) the tests import.
    globalSetup: ['tests/generateIpcRegistry.ts'],
  },
});
