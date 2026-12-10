// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
import { stdout } from 'node:process';

stdout.write('x');
