// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
import fs from 'node:fs';

fs.writeFileSync(1, 'x');
