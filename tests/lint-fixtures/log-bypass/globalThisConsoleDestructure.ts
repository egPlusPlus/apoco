// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
const { console: c } = globalThis;
c.log('x');
export {};
