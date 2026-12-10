// Lint fixture: an e2e launch that could run without Chromium's sandbox. e2eSandboxLint.test.ts expects eslint to refuse it.
import * as pw from '@playwright/test';
export const launch = () => pw._electron.launch({ args: ['.'] });
