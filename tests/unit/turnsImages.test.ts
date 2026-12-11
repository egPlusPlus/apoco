import { afterEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';
import { apiError, streamed } from './helpers/fakeAnthropic.js';
import { QUESTION, SENT, NOTE, setup, send, stopTelemetry } from './helpers/turnSetup.js';

afterEach(stopTelemetry);

describe('images (chat-05)', () => {
  const Image = z.object({
    type: z.literal('image'),
    source: z.object({ type: z.literal('base64'), media_type: z.string(), data: z.string() }),
  });
  const UserTurn = z.object({
    role: z.literal('user'),
    content: z.array(z.looseObject({ type: z.string() })),
  });

  async function attach(s: ReturnType<typeof setup>, width = 3200, height = 1600) {
    const png = await sharp({ create: { width, height, channels: 3, background: 'teal' } })
      .png()
      .toBuffer();
    const r = await s.attachments.add(png);
    if (!r.ok) throw new Error(r.error);
    return r.image.id;
  }

  it('sends the image block before the text, resized, and replays it on later turns', async () => {
    const s = setup([streamed(['first']), streamed(['second']), streamed(['third'])]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    const attachmentId = await attach(s);
    const started = await s.turns.send({
      sessionId: s.session.id,
      text: SENT,
      via: 'typed',
      attachmentId,
    });
    expect(started).toMatchObject({ ok: true, message: { text: SENT, attachmentId } });
    await s.turns.settled();
    await send(s, 'SENT-2');
    await s.turns.settled();

    for (const [i, request] of s.seen.slice(1).entries()) {
      const messages = z.array(z.unknown()).parse(request.body['messages']);
      const withImage = UserTurn.parse(messages[2]);
      // When it is the newest message, the route note follows it; replayed later, it doesn't.
      expect(withImage.content.map((b) => b.type)).toEqual(
        i === 0 ? ['image', 'text', 'text'] : ['image', 'text'],
      );
      if (i === 0) expect(withImage.content.at(-1)).toEqual(NOTE);
      const image = Image.parse(withImage.content[0]);
      expect(image.source.media_type).toBe('image/png');
      const meta = await sharp(Buffer.from(image.source.data, 'base64')).metadata();
      expect([meta.width, meta.height]).toEqual([1568, 784]);
    }
    expect(s.messages().map((m) => m.text)).toEqual([
      QUESTION,
      'first',
      SENT,
      'second',
      'SENT-2',
      'third',
    ]);
    const row = s.db
      .prepare('SELECT attachment_id, content_json FROM messages WHERE text = ?')
      .get(SENT);
    // content_json keeps the text only; the image is read from its file on each turn.
    expect(row).toEqual({
      attachment_id: attachmentId,
      content_json: JSON.stringify([{ type: 'text', text: SENT }]),
    });
  });

  it('refuses an attachment id that isn’t stored: nothing is stored or sent', async () => {
    const s = setup([streamed(['unused'])]);
    await expect(
      s.turns.send({
        sessionId: s.session.id,
        text: SENT,
        via: 'typed',
        attachmentId: '01J00000000000000000000000',
      }),
    ).rejects.toThrow();
    expect(s.messages().map((m) => m.text)).toEqual([QUESTION]);
    expect(s.seen).toEqual([]);
  });

  it('an image whose file is gone is left out; the text still goes', async () => {
    const s = setup([streamed(['first'])]);
    const attachmentId = await attach(s, 20, 20);
    s.db.prepare(`UPDATE messages SET attachment_id = ? WHERE role = 'user'`).run(attachmentId);
    const row = z
      .object({ path: z.string() })
      .parse(s.db.prepare('SELECT path FROM attachments').get());
    const dir = z.string().parse(Reflect.get(s.attachments, 'folder'));
    rmSync(join(dir, '..', row.path));
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    const first = UserTurn.parse(z.array(z.unknown()).parse(s.seen[0]?.body['messages'])[0]);
    expect(first.content).toEqual([{ type: 'text', text: QUESTION }, NOTE]);
  });

  it('spans hold the attachment id, never its bytes', async () => {
    const s = setup([streamed(['first'])]);
    const attachmentId = await attach(s, 30, 30);
    await s.turns.send({ sessionId: s.session.id, text: SENT, via: 'typed', attachmentId });
    await s.turns.settled();
    const turn = s.spans().find((sp) => sp.name === 'tutor.turn');
    expect(JSON.parse(turn?.attributes ?? '{}')).toMatchObject({ 'turn.history_images': 1 });
    for (const sp of s.spans()) expect(sp.attributes).not.toMatch(/iVBORw0KGgo|base64/);
  });
});

describe('image replay limits (chat-05 review)', () => {
  const MB = 1024 * 1024;
  const Turn = z.object({
    role: z.string(),
    content: z.array(z.looseObject({ type: z.string(), text: z.unknown().optional() })),
  });

  /** n user messages, each with its own stored attachment row, answered by the tutor. */
  function thread(s: ReturnType<typeof setup>, n: number): string[] {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) {
      const id = `01J0000000000000000000000${'ABCDEFGHJK'.charAt(i)}`;
      s.db
        .prepare('INSERT INTO attachments (id, sha256, mime, path, bytes) VALUES (?, ?, ?, ?, ?)')
        .run(id, String(i).padStart(64, 'a'), 'image/png', `attachments/${String(i)}.png`, 1);
      const at = Date.now() + 10 + i * 2;
      s.db
        .prepare(
          `INSERT INTO messages (id, session_id, role, text, content_json, attachment_id, via, created_at)
           VALUES (?, ?, 'user', ?, ?, ?, 'typed', ?)`,
        )
        .run(
          `01J1000000000000000000000${'ABCDEFGHJK'.charAt(i)}`,
          s.session.id,
          `IMG-${String(i)}`,
          JSON.stringify([{ type: 'text', text: `IMG-${String(i)}` }]),
          id,
          at,
        );
      // The tutor's reply before each of yours, so turns alternate.
      s.db
        .prepare(
          `INSERT INTO messages (id, session_id, role, text, via, created_at)
           VALUES (?, ?, 'tutor', ?, 'typed', ?)`,
        )
        .run(`01J2000000000000000000000${'ABCDEFGHJK'.charAt(i)}`, s.session.id, 'ok', at - 1);
      ids.push(id);
    }
    return ids;
  }

  /** A block of `size` bytes of base64, as a 3.7 MB image would be. */
  const block = (size: number) => ({
    type: 'image' as const,
    source: {
      type: 'base64' as const,
      media_type: 'image/png' as const,
      data: 'A'.repeat(Math.floor(size / 4) * 4),
    },
  });

  it('sends only the last 3 images; earlier ones keep their text and a placeholder', async () => {
    const s = setup([streamed(['seen'])], { imageBlock: () => block(4.9 * MB) });
    thread(s, 7);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    expect(s.seen).toHaveLength(1);
    expect(s.of('turn:error').map((e) => e.payload['kind'])).toEqual([]);
    expect(s.messages().at(-1)?.text).toBe('seen');
    const body = s.seen[0]?.body ?? {};
    expect(JSON.stringify(body).length).toBeLessThan(32 * MB);
    const users = z
      .array(Turn)
      .parse(body['messages'])
      .filter((m) => m.role === 'user');
    const shapes = users.map((m) => m.content.map((b) => (b.type === 'text' ? b.text : b.type)));
    expect(shapes.slice(1)).toEqual([
      ['[image shared earlier]', 'IMG-0'],
      ['[image shared earlier]', 'IMG-1'],
      ['[image shared earlier]', 'IMG-2'],
      ['[image shared earlier]', 'IMG-3'],
      ['image', 'IMG-4'],
      ['image', 'IMG-5'],
      ['image', 'IMG-6', NOTE.text],
    ]);
    const turn = s.spans().find((sp) => sp.name === 'tutor.turn');
    expect(JSON.parse(turn?.attributes ?? '{}')).toMatchObject({
      'turn.history_images': 3,
      'turn.history_images_omitted': 4,
    });
  });

  it('keeps the images sent under 15 MB of base64, dropping the oldest first', async () => {
    const s = setup([streamed(['seen'])], { imageBlock: () => block(6 * MB) });
    thread(s, 3);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    const users = z
      .array(Turn)
      .parse(s.seen[0]?.body['messages'])
      .filter((m) => m.role === 'user');
    expect(users.slice(1).map((m) => m.content[0]?.type === 'image')).toEqual([false, true, true]);
    const turn = s.spans().find((sp) => sp.name === 'tutor.turn');
    expect(JSON.parse(turn?.attributes ?? '{}')).toMatchObject({
      'turn.history_images': 2,
      'turn.history_images_omitted': 1,
    });
  });

  it('a 401 gives the message back with its image', async () => {
    const s = setup([apiError(401, 'authentication_error')]);
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } })
      .png()
      .toBuffer();
    const added = await s.attachments.add(png);
    if (!added.ok) throw new Error(added.error);
    const attachmentId = added.image.id;
    await s.turns.send({ sessionId: s.session.id, text: SENT, via: 'typed', attachmentId });
    await s.turns.settled();
    expect(s.of('turn:error').map((e) => e.payload['unsent'])).toEqual([
      expect.objectContaining({ text: SENT, attachmentId }),
    ]);
  });
});
