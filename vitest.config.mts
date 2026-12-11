import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    pool: 'forks',
    // Writes the IPC feature registries (src/generated/) the tests import.
    globalSetup: ['tests/generateIpcRegistry.ts'],
  },
});
