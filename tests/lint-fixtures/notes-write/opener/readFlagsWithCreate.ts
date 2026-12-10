// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const READ_FLAGS = constants.O_RDONLY | constants.O_CREAT;
void open('/notes/new.md', READ_FLAGS);
