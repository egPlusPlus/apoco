// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
const log = Reflect.get(console, 'log') as (s: string) => void;
log('x');
export {};
