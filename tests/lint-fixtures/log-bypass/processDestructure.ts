// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
const { stderr } = process;
stderr.write('x');
export {};
