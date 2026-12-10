// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
import { Console } from 'console';

export const c = Console;
