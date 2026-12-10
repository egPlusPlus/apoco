// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
import { openForRead } from '../../../src/main/notes/readOnlyFs.js';

export async function scribble(): Promise<void> {
  const handle = await openForRead('/notes/a.md');
  await handle.write('x');
}
