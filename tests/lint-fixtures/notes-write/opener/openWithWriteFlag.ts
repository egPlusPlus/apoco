// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
import { open } from 'node:fs/promises';

void open('/notes/a.md', 'w');
