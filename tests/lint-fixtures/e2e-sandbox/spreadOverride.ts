// Lint fixture: an e2e launch that could run without Chromium's sandbox. e2eSandboxLint.test.ts expects eslint to refuse it.
import { _electron as electron } from '@playwright/test';
const overrides: { chromiumSandbox?: boolean } = { chromiumSandbox: false };
export const launch = () => electron.launch({ chromiumSandbox: true, args: ['.'], ...overrides });
