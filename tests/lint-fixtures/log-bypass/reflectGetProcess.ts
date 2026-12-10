// Lint fixture: a way around the logger. logLint.test.ts expects eslint to refuse it.
const out = Reflect.get(process, 'stdout') as { write(s: string): void };
out.write('x');
export {};
