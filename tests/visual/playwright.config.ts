import { defineConfig } from '@playwright/test';

/**
 * scripts/check-no-visual-change only, inside the e2e container (ops/e2e/run.sh, visual mode):
 * `capture` drives one build through every state (APOCO_VISUAL_APP, APOCO_VISUAL_CAPTURE), and
 * `compare` checks two captures (APOCO_VISUAL_BASE, APOCO_VISUAL_HEAD, APOCO_VISUAL_REPORT).
 * The main e2e config never picks these up: its testDir is tests/e2e.
 */
export default defineConfig({
  testDir: '.',
  globalSetup: '../e2e/global-setup.ts',
  outputDir: '/tmp/visual-playwright',
  // One app at a time, every state in order: the capture is one long walk.
  workers: 1,
  timeout: 45 * 60_000,
  expect: { timeout: 20_000 },
  reporter: 'list',
  projects: [
    { name: 'capture', testMatch: 'capture.spec.ts' },
    { name: 'compare', testMatch: 'compare.spec.ts' },
  ],
});
