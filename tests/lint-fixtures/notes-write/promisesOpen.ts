// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
import { promises } from 'node:fs';

void promises.open('/notes/a.md', 'a');
