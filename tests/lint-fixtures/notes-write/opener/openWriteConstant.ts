// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

void open('/notes/a.md', constants.O_WRONLY);
