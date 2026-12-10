// Lint fixture: an e2e launch that could run without Chromium's sandbox. e2eSandboxLint.test.ts expects eslint to refuse it.
export const launch = async () => {
  const pw = await import('@playwright/test');
  return pw._electron.launch({ args: ['.'] });
};
