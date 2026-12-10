// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
// A FileHandle can chmod, chown and utimes even when opened read-only; only readOnlyFs.ts names it.
export type Handle = import('node:fs/promises').FileHandle;
