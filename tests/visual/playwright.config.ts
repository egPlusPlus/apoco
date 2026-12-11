import { defineConfig } from '@playwright/test';

/**
 * scripts/check-no-visual-change only, inside the e2e container (ops/e2e/run.sh, visual mode):
 * `capture` drives one build through the walk's parts (walk/*.spec.ts; APOCO_VISUAL_APP,
 * APOCO_VISUAL_CAPTURE), and `compare` checks two captures (APOCO_VISUAL_BASE,
 * APOCO_VISUAL_HEAD, APOCO_VISUAL_REPORT). run.sh starts one Playwright per part, each with its
 * own display, so each gets its own output folder (APOCO_VISUAL_PART).
 * The main e2e config never picks these up: its testDir is tests/e2e.
 */
export default defineConfig({
  testDir: '.',
  globalSetup: '../e2e/global-setup.ts',
  outputDir: `/tmp/visual-playwright/${process.env['APOCO_VISUAL_PART'] ?? 'all'}`,
  // One app per display: a part is one launch, walked in order.
  workers: 1,
  timeout: 20 * 60_000,
  expect: { timeout: 20_000 },
  reporter: 'list',
  projects: [
    { name: 'capture', testMatch: 'walk/*.spec.ts' },
    { name: 'compare', testMatch: 'compare.spec.ts' },
  ],
});
