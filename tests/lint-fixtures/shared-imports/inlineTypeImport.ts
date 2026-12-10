// Lint fixture: a relative value import in src/shared. sharedImportLint.test.ts expects eslint to refuse it.
import { type Kind } from './lib/sibling.js';
export type K = Kind;
