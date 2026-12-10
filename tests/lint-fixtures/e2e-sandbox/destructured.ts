// Lint fixture: an e2e launch that could run without Chromium's sandbox. e2eSandboxLint.test.ts expects eslint to refuse it.
import { _electron as electron } from '@playwright/test';
const { launch: start } = electron;
export const launch = () => start({ args: ['.'] });
