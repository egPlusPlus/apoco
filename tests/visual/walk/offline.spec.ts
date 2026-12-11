import { expect, test } from '@playwright/test';
import { ask, closeOpened, finishPart, startPart, startWithKey } from './app';

// One part of the capture walk (see ./app.ts): a reply that could not be fetched.

test.afterEach(closeOpened);

test('offline: a reply that could not be fetched', async () => {
  const part = await startPart({ name: 'offline', verdict: 'accept', claude: 'offline' });
  const { win, r } = part;
  await startWithKey(win);
  await ask(win);
  await expect(win.getByTestId('turn-problem')).toBeVisible({ timeout: 30_000 });
  await r.state('session-problem');
  await finishPart(part);
});
