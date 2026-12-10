// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
const { log } = console;
log('x');
export {};
