// Lint fixture: a relative value import in src/shared. sharedImportLint.test.ts expects eslint to refuse it.
import { value } from './lib/sibling.js';
export const c = value;
