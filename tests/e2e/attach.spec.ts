/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { APP_ARGS_WITH_KEYRING, FAKE_KEY, startWithFakeKey } from './fakeKey';

// Written from the chat-05 entry. APOCO_TEST_CLAUDE=fake: main's scripted transport checks each
// request as the real API would and, for a message with an image, answers with the image's type
// and size, so this test sees what was sent. The key is fake; nothing reaches the network.

const opened: ElectronApplication[] = [];
test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

async function launch(dataDir: string): Promise<{ app: ElectronApplication; win: Page }> {
  const app = await electron.launch({
    chromiumSandbox: true,
    args: APP_ARGS_WITH_KEYRING,
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
      APOCO_TEST_CLAUDE: 'fake',
    },
  });
  opened.push(app);
  const win = await app.firstWindow();
  await expect(win.getByRole('heading', { level: 1 })).toBeVisible();
  await startWithFakeKey(win);
  await expect(win.getByRole('heading', { name: 'Apoco', level: 1 })).toBeVisible();
  return { app, win };
}

async function openSession(win: Page, question: string) {
  await win.getByLabel('What’s on your mind?').fill(question);
  await win.getByLabel('What’s on your mind?').press('Enter');
  await expect(win.getByTestId('message-tutor')).toHaveCount(1, { timeout: 15_000 });
}

/**
 * Pastes (or drops) one file into the composer, as the OS would: a File in a DataTransfer.
 * `kind: 'png'` draws a width × height PNG in the page; `kind: 'text'` is text named photo.png.
 * The page script is a string because this project's e2e types have no DOM.
 */
async function put(
  win: Page,
  how: 'paste' | 'drop',
  file: { kind: 'png'; width: number; height: number; noise?: boolean } | { kind: 'text' },
) {
  const args = JSON.stringify({ how, file });
  await win.evaluate(`(async ({ how, file }) => {
    let blob;
    if (file.kind === 'png') {
      const canvas = document.createElement('canvas');
      canvas.width = file.width;
      canvas.height = file.height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#2a9d8f';
      ctx.fillRect(0, 0, file.width, file.height);
      if (file.noise) {
        const data = ctx.getImageData(0, 0, file.width, file.height);
        for (let i = 0; i < data.data.length; i += 1) data.data[i] = (Math.random() * 256) | 0;
        for (let i = 3; i < data.data.length; i += 4) data.data[i] = 255;
        ctx.putImageData(data, 0, 0);
      }
      blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    } else {
      blob = new Blob(['these are my notes, not a picture'], { type: 'image/png' });
    }
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'photo.png', { type: 'image/png' }));
    const target = document.getElementById('reply');
    const init = { bubbles: true, cancelable: true };
    target.dispatchEvent(
      how === 'paste'
        ? new ClipboardEvent('paste', { ...init, clipboardData: dt })
        : new DragEvent('drop', { ...init, dataTransfer: dt }),
    );
  })(${args})`);
}

function attachmentsIn(dataDir: string) {
  const db = new DatabaseSync(join(dataDir, 'tutor.db'), { readOnly: true });
  try {
    return {
      rows: db
        .prepare('SELECT id, sha256, mime, path, bytes FROM attachments')
        .all() as unknown as {
        id: string;
        sha256: string;
        mime: string;
        path: string;
        bytes: number;
      }[],
      linked: db
        .prepare(`SELECT attachment_id FROM messages WHERE attachment_id IS NOT NULL`)
        .all() as unknown as { attachment_id: string }[],
    };
  } finally {
    db.close();
  }
}

test('a pasted image is resized, stored by hash, sent as an image block, and shown in the thread', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await openSession(win, 'Why is my diagram wrong?');

  await put(win, 'paste', { kind: 'png', width: 3000, height: 1500 });
  await expect(win.getByTestId('attachment-pending').locator('img')).toHaveAttribute(
    'src',
    /^data:image\/png;base64,/,
  );
  const reply = win.getByLabel('Reply in your own words');
  await reply.fill('Here is my sketch');
  await reply.press('Enter');

  const mine = win.getByTestId('message-user');
  await expect(mine.locator('.message-text')).toHaveText('Here is my sketch');
  await expect(mine.locator('img')).toHaveAttribute('src', /^data:image\/png;base64,/);
  await expect(win.getByTestId('attachment-pending')).toHaveCount(0);
  // The scripted API saw an image block whose image is 1568 px on the long edge.
  await expect(win.getByTestId('message-tutor').nth(1)).toHaveText(
    'I see your image/png image, 1568×784 px.',
    { timeout: 15_000 },
  );

  opened.splice(0);
  await app.close();
  const { rows, linked } = attachmentsIn(dataDir);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (row === undefined) throw new Error('no attachment row');
  expect(linked).toEqual([{ attachment_id: row.id }]);
  expect(row.path).toBe(`attachments/${row.sha256}.png`);
  const file = join(dataDir, row.path);
  const bytes = readFileSync(file);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(row.sha256);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(await sharp(bytes).metadata()).toMatchObject({ format: 'png', width: 1568, height: 784 });
});

test('a dropped image attaches too; a disguised non-image is refused and nothing is stored', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await openSession(win, 'What does this chart show?');

  await put(win, 'paste', { kind: 'text' });
  await expect(win.getByTestId('attachment-problem')).toHaveText(
    'Only PNG, JPEG, WebP or GIF images can be attached.',
  );
  await expect(win.getByTestId('attachment-pending')).toHaveCount(0);

  await put(win, 'drop', { kind: 'png', width: 200, height: 100 });
  await expect(win.getByTestId('attachment-pending').locator('img')).toBeVisible();
  await expect(win.getByTestId('attachment-problem')).toHaveCount(0);
  await win.getByRole('button', { name: 'Remove image' }).click();
  await expect(win.getByTestId('attachment-pending')).toHaveCount(0);

  opened.splice(0);
  await app.close();
  // The dropped one was stored (and removed only from the composer); the text file never was.
  const { rows, linked } = attachmentsIn(dataDir);
  expect(rows.map((r) => r.mime)).toEqual(['image/png']);
  expect(linked).toEqual([]);
});

test('Enter right after a paste waits for the image and sends it with the message', async () => {
  const { win } = await launch(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  await openSession(win, 'Is this noise random?');
  const reply = win.getByLabel('Reply in your own words');
  await reply.fill('Look at this');
  // Random pixels: storing this takes main a while (it shrinks it to fit), so Enter lands first.
  await put(win, 'paste', { kind: 'png', width: 2000, height: 1800, noise: true });
  await reply.press('Enter');

  const mine = win.getByTestId('message-user');
  await expect(mine.locator('.message-text')).toHaveText('Look at this', { timeout: 15_000 });
  await expect(mine.locator('img')).toHaveAttribute('src', /^data:image\/png;base64,/);
  await expect(win.getByTestId('message-tutor').nth(1)).toContainText(
    'I see your image/png image',
    {
      timeout: 15_000,
    },
  );
  await expect(win.getByTestId('attachment-pending')).toHaveCount(0);
});

test('a 401 gives the message back with its image, and a working key sends both', async () => {
  const { win } = await launch(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  await openSession(win, 'Why is my graph lopsided?');
  // The saved key stops working: the scripted API answers 401 to a key holding "-revoked-".
  const revoked = 'sk-ant-fake-e2e-revoked-0123456789-abcdefghij-RVKD';
  const set = (key: string) =>
    win.evaluate(
      (k) =>
        (
          globalThis as unknown as { apoco: { setKey(k: string): Promise<{ ok: boolean }> } }
        ).apoco.setKey(k),
      key,
    );
  expect((await set(revoked)).ok).toBe(true);

  await put(win, 'paste', { kind: 'png', width: 300, height: 200 });
  await expect(win.getByTestId('attachment-pending').locator('img')).toBeVisible();
  const reply = win.getByLabel('Reply in your own words');
  await reply.fill('Here is the graph');
  await reply.press('Enter');
  await expect(win.getByTestId('key-gate')).toBeVisible({ timeout: 15_000 });

  expect((await set(FAKE_KEY.text)).ok).toBe(true);
  await win
    .getByRole('navigation', { name: 'Sidebar' })
    .getByRole('button', { name: 'Home', exact: true })
    .click();
  await win.getByRole('button', { name: 'Why is my graph lopsided?' }).click();
  await expect(reply).toHaveValue('Here is the graph');
  await expect(win.getByTestId('attachment-pending').locator('img')).toBeVisible();
  await reply.press('Enter');
  const mine = win.getByTestId('message-user');
  await expect(mine.locator('img')).toHaveAttribute('src', /^data:image\/png;base64,/);
  await expect(win.getByTestId('message-tutor').nth(1)).toHaveText(
    'I see your image/png image, 300×200 px.',
    { timeout: 15_000 },
  );
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
