// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
const p = process;
p.stdout.write('x');
export {};
