import { expect, test } from '@playwright/test';
import { FAKE_KEY } from '../../e2e/fakeKey';
import { closeOpened, finishPart, go, setUpVoice, startPart, startWithKey } from './app';

// One part of the capture walk (see ./app.ts): Home, Settings and Agents with a working key.

test.afterEach(closeOpened);

test('tutor screens: Home, Settings and Agents with a working key', async () => {
  const part = await startPart({
    name: 'tutor-screens',
    verdict: 'accept',
    claude: 'fake-markdown-all',
  });
  const { app, win, r } = part;
  await startWithKey(win);
  await r.state('home');

  // A question near the length limit shows its count.
  const askField = win.getByLabel('What’s on your mind?');
  await askField.fill('cache '.repeat(3_300));
  await expect(win.getByTestId('ask-count')).toHaveText('19,800 / 20,000');
  await r.state('home-long-question');
  await askField.fill('');

  const mic = win.getByRole('button', { name: 'Voice mode' });
  await mic.click();
  await expect(win.getByTestId('mic-notice')).toBeVisible();
  await r.state('home-mic-notice');

  await go(win, 'Settings');
  await expect(win.getByTestId('key-status')).toHaveText(`Key saved · ending in ${FAKE_KEY.last4}`);
  await expect(win.getByRole('region', { name: 'Usage this month' })).toBeVisible();
  await r.state('settings-key-ok');

  await win.getByRole('button', { name: 'Remove', exact: true }).click();
  const confirm = win.getByRole('alertdialog', { name: 'Remove API key' });
  await expect(confirm).toBeVisible();
  await r.state('settings-confirm-removal');
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toHaveCount(0);

  await setUpVoice('tutor-screens', app, win);
  await r.state('settings-voice-ready');

  await win.getByRole('switch', { name: 'Builder mode' }).click();
  await expect(win.getByRole('switch', { name: 'Builder mode' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await r.state('settings-builder-on');
  await go(win, 'Agents');
  await expect(win.getByRole('heading', { name: 'Agents', level: 1 })).toBeVisible();
  await expect(win.getByTestId('prompt-version')).toHaveText('Version 1 · default');
  await r.state('agents');
  await finishPart(part);
});
