// Lint fixture: an e2e launch that could run without Chromium's sandbox. e2eSandboxLint.test.ts expects eslint to refuse it.
import { _electron as electron } from '@playwright/test';
export const launch = () =>
  electron.launch({
    args: ['.'],
    env: Object.assign({}, { chromiumSandbox: true }) as unknown as Record<string, string>,
  });
