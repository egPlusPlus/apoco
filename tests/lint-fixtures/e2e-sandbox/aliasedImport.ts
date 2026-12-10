// Lint fixture: an e2e launch that could run without Chromium's sandbox. e2eSandboxLint.test.ts expects eslint to refuse it.
import { _electron as app } from '@playwright/test';
export const launch = () => app.launch({ args: ['.'], chromiumSandbox: true });
