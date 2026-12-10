// Lint fixture: a sandboxed e2e launch. e2eSandboxLint.test.ts expects eslint to allow it.
import { _electron as electron } from '@playwright/test';
export const launch = () => electron.launch({ args: ['.'], chromiumSandbox: true, env: {} });
