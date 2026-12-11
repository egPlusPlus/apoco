import { expect, test } from '@playwright/test';
import {
  REVOKED_KEY,
  ask,
  closeOpened,
  finishPart,
  repliesDone,
  setKey,
  startPart,
  startWithKey,
} from './app';

// One part of the capture walk (see ./app.ts): a saved key Anthropic stops accepting.

test.afterEach(closeOpened);

test('revoked: a saved key Anthropic stops accepting', async () => {
  const part = await startPart({ name: 'revoked', verdict: 'accept', claude: 'fake' });
  const { win, r } = part;
  await startWithKey(win);
  await ask(win);
  await repliesDone(win, 1);
  await setKey(win, REVOKED_KEY);
  const reply = win.getByLabel('Reply in your own words');
  await reply.fill('It writes the database first.');
  await reply.press('Enter');
  const gate = win.getByTestId('key-gate');
  await expect(gate).toBeVisible();
  await r.state('key-gate-rejected');
  await gate.getByRole('button', { name: 'Open settings' }).click();
  await expect(win.getByTestId('key-status')).toHaveText(
    'The saved key isn’t working · ending in RVKD',
  );
  await r.state('settings-key-rejected');
  await finishPart(part);
});
