// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
import { writeFileSync } from 'original-fs';

writeFileSync('/notes/a.md', '');
