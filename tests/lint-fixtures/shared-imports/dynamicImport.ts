// Lint fixture: a relative value import in src/shared. sharedImportLint.test.ts expects eslint to refuse it.
export const load = () => import('./lib/sibling.js');
