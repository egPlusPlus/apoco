// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
globalThis.process.stderr.write('x');
export {};
