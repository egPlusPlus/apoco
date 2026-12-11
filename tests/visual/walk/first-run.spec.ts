import { expect, test } from '@playwright/test';
import { FAKE_KEY } from '../../e2e/fakeKey';
import { closeOpened, finishPart, go, startPart } from './app';

// One part of the capture walk (see ./app.ts): no key yet, then a key Anthropic rejects.

test.afterEach(closeOpened);

test('first run: no key, then a key Anthropic rejects', async () => {
  const part = await startPart({ name: 'first-run', verdict: 'reject', claude: 'offline' });
  const { win, r } = part;
  await expect(win.getByTestId('key-gate')).toBeVisible();
  await r.state('key-gate');
  await go(win, 'Settings');
  await expect(win.getByRole('heading', { name: 'Claude API key' })).toBeVisible();
  await r.state('settings-key-missing');
  await win.getByLabel('API key', { exact: true }).fill(FAKE_KEY.text);
  await win.getByRole('button', { name: 'Save key' }).click();
  await expect(win.getByTestId('key-message')).toHaveText(
    'Anthropic rejected that key. Nothing was saved.',
  );
  await r.state('settings-key-invalid');
  await finishPart(part);
});
