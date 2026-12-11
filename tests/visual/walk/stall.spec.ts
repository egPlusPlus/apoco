import { expect, test } from '@playwright/test';
import { ask, closeOpened, finishPart, startPart, startWithKey } from './app';

// One part of the capture walk (see ./app.ts): a reply mid-stream, then stopped.

test.afterEach(closeOpened);

test('stall: a reply mid-stream, then stopped', async () => {
  const part = await startPart({ name: 'stall', verdict: 'accept', claude: 'fake-stall' });
  const { win, r } = part;
  await startWithKey(win);
  await ask(win);
  await expect(win.getByRole('button', { name: 'Stop' })).toBeVisible();
  await r.state('session-streaming');
  await win.getByRole('button', { name: 'Stop' }).click();
  await expect(win.getByTestId('interrupted')).toBeVisible();
  await r.state('session-stopped');
  await finishPart(part);
});
