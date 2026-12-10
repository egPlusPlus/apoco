// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
import { stderr } from 'process';

stderr.write('x');
