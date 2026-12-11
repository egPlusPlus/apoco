// Lint fixture: a relative value import in src/shared. sharedImportLint.test.ts expects eslint to refuse it.
// Only src/shared/ipc.ts may import the generated feature contracts; from a feature's own
// contract file it would be an import cycle with the generated file.
import { ipcContracts } from '../generated/ipcContracts';
export const c = ipcContracts;
