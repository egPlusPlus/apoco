import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { registerAttachmentIpc } from '../../src/main/attachments/attachmentIpc.js';
import { AttachmentStore } from '../../src/main/attachments/attachmentStore.js';
import { migrate, openDb } from '../../src/main/db/db.js';
import type { IpcLike, IpcListener } from '../../src/main/ipcGuard.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { MAX_IMAGE_INPUT_BYTES, attachmentChannels } from '../../src/shared/attachmentIpc.js';

// attachment:add and query:attachment behind the guard (architecture "IPC": attachment:add
// invoke, image bytes → attachmentId). Only the app's window may call, with exactly bytes.

const APP = { senderFrame: { url: 'app://apoco/' } };

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup() {
  const db = openDb(':memory:');
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const store = new AttachmentStore(db, mkdtempSync(join(tmpdir(), 'apoco-attach-ipc-')));
  const handlers = new Map<string, IpcListener>();
  const ipc: IpcLike = { handle: (c, l) => handlers.set(c, l), on: () => undefined };
  registerAttachmentIpc(ipc, { store, tracer: telemetry.tracer });
  const invoke = (channel: string, event: unknown, ...args: unknown[]) => {
    const h = handlers.get(channel);
    if (h === undefined) throw new Error(`no handler for ${channel}`);
    return h(event as Parameters<IpcListener>[0], ...args);
  };
  const count = () =>
    z.object({ n: z.number() }).parse(db.prepare('SELECT count(*) AS n FROM attachments').get()).n;
  const spans = () =>
    z
      .array(z.object({ name: z.string(), attributes: z.string() }))
      .parse(db.prepare('SELECT name, attributes FROM spans').all());
  return { invoke, count, spans, handlers };
}

const png = (w: number, h: number) =>
  sharp({ create: { width: w, height: h, channels: 4, background: 'white' } })
    .png()
    .toBuffer();

describe('attachment:add', () => {
  it('stores bytes from the app window and answers the id, which query:attachment serves', async () => {
    const s = setup();
    const r = await s.invoke(attachmentChannels.add, APP, new Uint8Array(await png(2000, 100)));
    const { attachmentId } = z.object({ ok: z.literal(true), attachmentId: z.string() }).parse(r);
    const url = z.string().parse(await s.invoke(attachmentChannels.get, APP, attachmentId));
    const meta = await sharp(Buffer.from(url.split(',')[1] ?? '', 'base64')).metadata();
    expect([meta.width, meta.height]).toEqual([1568, 78]);
    expect(await s.invoke(attachmentChannels.get, APP, '01J00000000000000000000000')).toBeNull();
  });

  it('refuses another sender, and any payload that isn’t one byte array within the cap', async () => {
    const s = setup();
    const bytes = new Uint8Array(await png(4, 4));
    await expect(
      s.invoke(attachmentChannels.add, { senderFrame: { url: 'https://evil.example/' } }, bytes),
    ).rejects.toThrow('unknown sender');
    await expect(s.invoke(attachmentChannels.get, APP, '../../etc/passwd')).rejects.toThrow();
    for (const args of [
      ['iVBORw0KGgo='],
      [Array.from(bytes)],
      [bytes, bytes],
      [new Uint8Array()],
      [new Uint8Array(MAX_IMAGE_INPUT_BYTES + 1)],
    ])
      expect(await s.invoke(attachmentChannels.add, APP, ...args)).toEqual({
        ok: false,
        error: 'unsupported',
      });
    expect(s.count()).toBe(0);
  });

  it('a disguised non-image is refused and nothing is stored', async () => {
    const s = setup();
    const text = new TextEncoder().encode('these are my notes, renamed to photo.png');
    expect(await s.invoke(attachmentChannels.add, APP, text)).toEqual({
      ok: false,
      error: 'unsupported',
    });
    expect(s.count()).toBe(0);
  });

  it('its span holds sizes, dims and the id, never the bytes', async () => {
    const s = setup();
    await s.invoke(attachmentChannels.add, APP, new Uint8Array(await png(1600, 800)));
    const span = s.spans().find((sp) => sp.name === 'attachment.add');
    expect(JSON.parse(span?.attributes ?? '{}')).toMatchObject({
      'ipc.channel': 'attachment:add',
      'attachment.mime': 'image/png',
      'attachment.input_width': 1600,
      'attachment.input_height': 800,
      'attachment.width': 1568,
      'attachment.height': 784,
      'attachment.deduped': false,
    });
    for (const sp of s.spans()) expect(sp.attributes).not.toMatch(/iVBORw0KGgo|data:image/);
  });
});
