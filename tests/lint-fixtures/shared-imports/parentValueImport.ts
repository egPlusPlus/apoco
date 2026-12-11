// Lint fixture: a relative value import in src/shared. sharedImportLint.test.ts expects eslint to refuse it.
import { contract } from '../../../src/shared/ipc.js';
export const c = contract;
