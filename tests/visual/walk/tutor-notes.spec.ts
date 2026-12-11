import { expect, test } from '@playwright/test';
import {
  closeOpened,
  finishPart,
  go,
  nextPick,
  notesFolder,
  startPart,
  statesOf,
  tutorReady,
} from './app';

// One part of the capture walk (see ./app.ts): the notes folder: empty, listed, and busy choosing.

test.afterEach(closeOpened);

test('tutor notes: the notes folder empty, listed and busy', async () => {
  const part = await startPart({
    name: 'tutor-notes',
    verdict: 'accept',
    claude: 'fake-markdown-all',
  });
  const { app, win, r } = part;
  await tutorReady('tutor-notes', app, win);
  await go(win, 'Notes');
  await expect(win.getByRole('heading', { name: 'Notes folder' })).toBeVisible();
  await r.state('notes-empty');
  await nextPick(app, notesFolder());
  await win.getByRole('button', { name: 'Choose notes folder…' }).click();
  await expect(win.getByTestId('note-file')).toHaveCount(2);
  // Extraction runs on its own; wait until it is done so both builds show the same counts.
  await expect
    .poll(async () => win.getByTestId('note-file').evaluateAll(statesOf), { timeout: 60_000 })
    .toEqual(['current', 'current']);
  await expect(win.getByTestId('notes-extraction')).toHaveText('2 extracted · 0 queued', {
    timeout: 60_000,
  });
  await r.state('notes');

  // Controls disabled while main is busy: a folder dialog that never answers.
  await nextPick(app, null);
  await win.getByRole('button', { name: 'Change folder…' }).click();
  await expect(win.getByRole('button', { name: 'Choosing…' })).toBeDisabled();
  await r.state('notes-choosing');
  await finishPart(part);
});
