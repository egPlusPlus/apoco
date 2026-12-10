// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
import { writeSync } from 'node:fs';

writeSync(2, 'x');
