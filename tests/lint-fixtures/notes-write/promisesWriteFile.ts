// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
import { writeFile } from 'node:fs/promises';

void writeFile('/notes/a.md', '');
