// Lint fixture: a way to change the notes folder. notesWriteLint.test.ts expects eslint to refuse it.
import { openForRead } from '../../../src/main/notes/readOnlyFs.js';

export async function cut(): Promise<void> {
  const handle = await openForRead('/notes/a.md');
  // @ts-expect-error -- not on a ReadOnlyFile: the type is the first guard, this lint rule the second
  await handle.truncate(0);
}
