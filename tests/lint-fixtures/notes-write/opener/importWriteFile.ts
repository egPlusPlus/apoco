// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
import { writeFile } from 'node:fs/promises';

export const w = writeFile;
