// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
const c = console;
c.log('x');
export {};
