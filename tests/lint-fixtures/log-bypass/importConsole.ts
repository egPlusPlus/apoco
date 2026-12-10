// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
import { log } from 'node:console';

log('x');
