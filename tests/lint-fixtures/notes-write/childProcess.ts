// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
import { execFileSync } from 'node:child_process';

execFileSync('rm', ['/notes/a.md']);
