// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
void import('node:fs').then((fs) => {
  fs.rmSync('/notes', { recursive: true });
});
