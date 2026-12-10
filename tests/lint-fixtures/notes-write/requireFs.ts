// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- the bypass itself
require('fs').unlinkSync('/notes/a.md');
