import { expect, test } from '@playwright/test';
import {
  ask,
  closeOpened,
  finishPart,
  go,
  pasteImage,
  repliesDone,
  silentMicrophone,
  startPart,
  tutorReady,
} from './app';

// One part of the capture walk (see ./app.ts): a tutoring session (Markdown, attachments,
// voice), the questions list, and a key test that never answers.

test.afterEach(closeOpened);

test('tutor session: a session, the questions list and a busy key test', async () => {
  const part = await startPart({
    name: 'tutor-session',
    verdict: 'accept',
    claude: 'fake-markdown-all',
  });
  const { app, win, r } = part;
  await tutorReady('tutor-session', app, win);
  await ask(win);
  await repliesDone(win, 1);
  await expect(win.getByTestId('message-tutor').locator('table')).toBeVisible();
  await r.state('session-markdown');

  await pasteImage(win);
  await r.state('session-pending-attachment');

  const reply = win.getByLabel('Reply in your own words');
  await reply.fill('Here is my sketch.');
  await reply.press('Enter');
  await repliesDone(win, 2);
  await expect(win.getByTestId('message-tutor').nth(1)).toContainText('I see your image/png');
  await r.state('session-image-sent');

  await win.getByRole('button', { name: 'Voice mode' }).click();
  await expect(win.getByTestId('hold-to-talk')).toBeVisible();
  await r.state('session-hold-to-talk');

  // Held from the keyboard, with a silent microphone so nothing is heard or transcribed.
  // Focus moving or the pointer leaving would release it, so only the state is captured.
  await silentMicrophone(win);
  const hold = win.getByTestId('hold-to-talk');
  await hold.focus();
  await win.keyboard.down('Space');
  await expect(hold).toHaveAttribute('aria-pressed', 'true');
  await r.state('session-holding', { still: true });
  await win.keyboard.up('Space');
  await expect(hold).toHaveAttribute('aria-pressed', 'false');

  await win.getByRole('button', { name: '← Home' }).click();
  await expect(win.getByRole('heading', { name: 'Your questions' })).toBeVisible();
  await r.state('home-questions');

  // And a key test that never answers.
  await go(win, 'Settings');
  // A stub for this capture only: the app's own handler, which registerIpc guards, is swapped
  // for one that never answers so the busy state stays.
  // eslint-disable-next-line no-restricted-syntax -- test stub of a handler registerIpc made
  await app.evaluate(({ ipcMain }) => {
    // eslint-disable-next-line no-restricted-syntax -- test stub of a handler registerIpc made
    ipcMain.removeHandler('key:test');
    // Kept on main's global object so it is never garbage-collected (see nextPick in ./app.ts).
    const never = new Promise<never>(() => undefined);
    const main = globalThis as unknown as { apocoVisualNever?: unknown[] };
    (main.apocoVisualNever ??= []).push(never);
    // eslint-disable-next-line no-restricted-syntax -- test stub of a handler registerIpc made
    ipcMain.handle('key:test', () => never);
  });
  await win.getByRole('button', { name: 'Test connection' }).click();
  await expect(win.getByRole('button', { name: 'Testing…' })).toBeDisabled();
  await r.state('settings-key-busy');
  await finishPart(part);
});
