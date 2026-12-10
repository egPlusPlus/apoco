// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
import * as fs from 'fs';

fs.unlinkSync('/notes/a.md');
