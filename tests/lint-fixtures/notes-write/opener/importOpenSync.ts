// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
import { openSync } from 'node:fs';

export const fd = openSync;
