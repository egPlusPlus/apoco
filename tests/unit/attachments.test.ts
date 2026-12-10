/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { createHash, randomFillSync } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AttachmentStore, MAX_INPUT_PIXELS } from '../../src/main/attachments/attachmentStore.js';
import { migrate, openDb } from '../../src/main/db/db.js';
import {
  AttachmentAddRequestSchema,
  MAX_IMAGE_INPUT_BYTES,
  MAX_IMAGE_STORED_BYTES,
  sniffImage,
} from '../../src/shared/attachmentIpc.js';

// Written from the chat-05 entry and architecture/index.html (attachments table, attachments/
// folder named by SHA-256, attachment:add "resized to ≤ 1568 px").

const ascii = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));

function image(width: number, height: number, format: 'png' | 'jpeg' | 'webp' | 'gif') {
  return sharp({ create: { width, height, channels: 3, background: '#c0392b' } })
    .toFormat(format)
    .toBuffer();
}

/** A real PNG header claiming width × height, with a valid CRC, and no pixels behind it. */
function pngClaiming(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', ihdr),
    chunk('IDAT', Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** GIF LZW data with min code size 2 that clears before every pixel, so every code is 3 bits. */
function lzwLiterals(indices: readonly number[]): Buffer {
  const out: number[] = [];
  let bits = 0;
  let n = 0;
  for (const code of [...indices.flatMap((i) => [4, i]), 5]) {
    bits |= code << n;
    n += 3;
    for (; n >= 8; n -= 8, bits >>= 8) out.push(bits & 0xff);
  }
  if (n > 0) out.push(bits & 0xff);
  return Buffer.from(out);
}

/** A hand-made 2×2 GIF of two frames: all red, then all blue. */
function twoFrameGif(): Buffer {
  const frame = (index: number) => {
    const data = lzwLiterals([index, index, index, index]);
    return Buffer.concat([
      Buffer.from([0x21, 0xf9, 4, 0, 10, 0, 0, 0]),
      Buffer.from([0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0]),
      Buffer.from([2, data.length]),
      data,
      Buffer.from([0]),
    ]);
  };
  return Buffer.concat([
    Buffer.from('GIF89a', 'latin1'),
    Buffer.from([2, 0, 2, 0, 0x80, 0, 0]),
    Buffer.from([255, 0, 0, 0, 0, 255]),
    frame(0),
    frame(1),
    Buffer.from([0x3b]),
  ]);
}

const firstPixel = async (bytes: Buffer, page = 0) => [
  ...(await sharp(bytes, { page }).removeAlpha().raw().toBuffer()).subarray(0, 3),
];

function setup() {
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'apoco-attach-'));
  const store = new AttachmentStore(db, dir);
  const rows = () =>
    z
      .array(
        z.object({
          id: z.string(),
          sha256: z.string(),
          mime: z.string(),
          path: z.string(),
          bytes: z.number(),
        }),
      )
      .parse(db.prepare('SELECT id, sha256, mime, path, bytes FROM attachments').all());
  const files = () => {
    try {
      return readdirSync(join(dir, 'attachments'));
    } catch {
      return [];
    }
  };
  return { db, dir, store, rows, files };
}

describe('sniffImage', () => {
  it('names the four formats by their magic bytes', async () => {
    expect(sniffImage(await image(2, 2, 'png'))).toBe('image/png');
    expect(sniffImage(await image(2, 2, 'jpeg'))).toBe('image/jpeg');
    expect(sniffImage(await image(2, 2, 'webp'))).toBe('image/webp');
    expect(sniffImage(await image(2, 2, 'gif'))).toBe('image/gif');
    expect(sniffImage(ascii('GIF87a'))).toBe('image/gif');
  });

  it('refuses anything else, whatever it is called', () => {
    expect(sniffImage(ascii('just some notes, saved as photo.png'))).toBeNull();
    expect(sniffImage(ascii('RIFF\0\0\0\0WAVEfmt '))).toBeNull();
    expect(sniffImage(ascii('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffImage(ascii('\x89PNG'))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });
});

describe('attachment:add payload', () => {
  it('takes bytes up to the input cap, nothing empty, bigger or not bytes', () => {
    expect(AttachmentAddRequestSchema.safeParse(new Uint8Array(1)).success).toBe(true);
    expect(
      AttachmentAddRequestSchema.safeParse(new Uint8Array(MAX_IMAGE_INPUT_BYTES)).success,
    ).toBe(true);
    expect(
      AttachmentAddRequestSchema.safeParse(new Uint8Array(MAX_IMAGE_INPUT_BYTES + 1)).success,
    ).toBe(false);
    expect(AttachmentAddRequestSchema.safeParse(new Uint8Array()).success).toBe(false);
    expect(AttachmentAddRequestSchema.safeParse('iVBORw0KGgo=').success).toBe(false);
    expect(AttachmentAddRequestSchema.safeParse([137, 80, 78, 71]).success).toBe(false);
  });
});

describe('AttachmentStore.add', () => {
  it('resizes to 1568 px on the long edge and stores it owner-only, named by the hash of its bytes', async () => {
    const { store, dir, rows } = setup();
    const r = await store.add(await image(3000, 1500, 'png'));
    if (!r.ok) throw new Error(r.error);
    expect(r.image).toMatchObject({
      mime: 'image/png',
      input: { width: 3000, height: 1500 },
      stored: { width: 1568, height: 784 },
      deduped: false,
    });
    const [row] = rows();
    if (row === undefined) throw new Error('no row');
    const file = join(dir, 'attachments', `${row.sha256}.png`);
    const bytes = readFileSync(file);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(row.sha256);
    expect(row).toEqual({
      id: r.image.id,
      sha256: row.sha256,
      mime: 'image/png',
      path: `attachments/${row.sha256}.png`,
      bytes: bytes.length,
    });
    expect(await sharp(bytes).metadata()).toMatchObject({
      width: 1568,
      height: 784,
      format: 'png',
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'attachments')).mode & 0o777).toBe(0o700);
  });

  it('keeps tall images’ height at 1568 and never enlarges small ones', async () => {
    const { store } = setup();
    const tall = await store.add(await image(400, 2000, 'jpeg'));
    const small = await store.add(await image(120, 80, 'webp'));
    expect(tall.ok && tall.image.stored).toEqual({ width: 314, height: 1568 });
    expect(small.ok && small.image.stored).toEqual({ width: 120, height: 80 });
  });

  it('keeps only the first frame of an animated GIF', async () => {
    const { store, dir, rows } = setup();
    const gif = twoFrameGif();
    expect((await sharp(gif).metadata()).pages).toBe(2);
    expect(await firstPixel(gif, 1)).toEqual([0, 0, 255]);
    const r = await store.add(gif);
    expect(r.ok && r.image).toMatchObject({ mime: 'image/gif', stored: { width: 2, height: 2 } });
    const stored = readFileSync(join(dir, rows()[0]?.path ?? 'missing'));
    expect((await sharp(stored).metadata()).pages ?? 1).toBe(1);
    expect(await firstPixel(stored)).toEqual([255, 0, 0]);
  });

  it('stores each format as itself, under its own extension', async () => {
    const { store, rows } = setup();
    for (const format of ['jpeg', 'webp', 'gif'] as const) {
      const r = await store.add(await image(30, 20, format));
      expect(r.ok && r.image.stored).toEqual({ width: 30, height: 20 });
    }
    expect(rows().map((r) => r.mime)).toEqual(['image/jpeg', 'image/webp', 'image/gif']);
    expect(rows().map((r) => r.path.split('.').at(-1))).toEqual(['jpg', 'webp', 'gif']);
  });

  it('dedupes: the same image twice is one file and one row', async () => {
    const { store, rows, files } = setup();
    const bytes = await image(50, 50, 'png');
    const a = await store.add(bytes);
    const b = await store.add(bytes);
    if (!a.ok || !b.ok) throw new Error('not stored');
    expect(b.image.id).toBe(a.image.id);
    expect(b.image.deduped).toBe(true);
    expect(rows()).toHaveLength(1);
    expect(files()).toHaveLength(1);
  });

  it('refuses a disguised non-image, and an image whose bytes don’t match their magic', async () => {
    const { store, rows, files } = setup();
    const png = await image(10, 10, 'png');
    const gifHeaderOnPng = Buffer.concat([ascii('GIF89a'), png.subarray(6)]);
    const pngMagicGarbage = Buffer.concat([png.subarray(0, 8), Buffer.alloc(200, 7)]);
    for (const bytes of [ascii('not an image at all'), gifHeaderOnPng, pngMagicGarbage])
      expect(await store.add(bytes)).toEqual({ ok: false, error: 'unsupported' });
    expect(rows()).toEqual([]);
    expect(files()).toEqual([]);
  });

  it('refuses a decompression bomb by its header, before decoding it', async () => {
    const { store, rows, files } = setup();
    const side = Math.ceil(Math.sqrt(MAX_INPUT_PIXELS)) + 1;
    expect(await store.add(pngClaiming(side, side))).toEqual({
      ok: false,
      error: 'too-many-pixels',
    });
    expect(await store.add(pngClaiming(100_000, 100_000))).toEqual({
      ok: false,
      error: 'too-many-pixels',
    });
    expect(rows()).toEqual([]);
    expect(files()).toEqual([]);
  });

  it('refuses more than the input cap without looking at it', async () => {
    const { store } = setup();
    const big = new Uint8Array(MAX_IMAGE_INPUT_BYTES + 1);
    big.set(await image(2, 2, 'png'));
    expect(await store.add(big)).toEqual({ ok: false, error: 'too-large' });
  });
});

describe('reading an attachment back', () => {
  it('serves a data: URL and an image block from the hashed file, never from the row’s path', async () => {
    const { db, store } = setup();
    const r = await store.add(await image(20, 10, 'png'));
    if (!r.ok) throw new Error(r.error);
    db.prepare(`UPDATE attachments SET path = '../../../../etc/passwd'`).run();
    const url = await store.dataUrl(r.image.id);
    expect(url).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
    const block = store.imageBlock(r.image.id);
    expect(block).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: url?.split(',')[1] },
    });
  });

  it('answers null for an unknown id, a non-id, or a missing file', async () => {
    const { store, dir, rows } = setup();
    expect(await store.dataUrl('01J00000000000000000000000')).toBeNull();
    expect(store.imageBlock('../../etc/passwd')).toBeNull();
    const r = await store.add(await image(20, 10, 'gif'));
    if (!r.ok) throw new Error(r.error);
    const { rmSync } = await import('node:fs');
    rmSync(join(dir, rows()[0]?.path ?? 'missing'));
    expect(await store.dataUrl(r.image.id)).toBeNull();
    expect(store.imageBlock(r.image.id)).toBeNull();
  });
});

describe('review findings (chat-05)', () => {
  const MARKER = 'MARKER-exif-secret-4f1c';

  /** Random pixels: images that don't compress, as photos of noise don't. */
  function noise(width: number, height: number) {
    const raw = randomFillSync(Buffer.alloc(width * height * 3));
    return sharp(raw, { raw: { width, height, channels: 3 } });
  }

  it('stored images are small enough that their base64 is at most 5 MB', () => {
    expect(Math.ceil(MAX_IMAGE_STORED_BYTES / 3) * 4).toBeLessThanOrEqual(5 * 1024 * 1024);
  });

  it('shrinks an image that is too big at 1568 px until it fits, instead of refusing it', async () => {
    const { store, dir, rows } = setup();
    const png = await noise(1568, 1568).png().toBuffer();
    expect(png.length).toBeGreaterThan(MAX_IMAGE_STORED_BYTES);
    const r = await store.add(png);
    if (!r.ok) throw new Error(r.error);
    const stored = readFileSync(join(dir, rows()[0]?.path ?? 'missing'));
    expect(stored.length).toBeLessThanOrEqual(MAX_IMAGE_STORED_BYTES);
    expect(r.image.bytes).toBe(stored.length);
    expect(r.image.stored.width).toBeLessThan(1568);
    expect(r.image.stored.width).toBe(r.image.stored.height);
  });

  it('re-encodes a large high-quality JPEG under the cap at full size', async () => {
    const { store } = setup();
    const jpeg = await noise(1568, 1200)
      .jpeg({ quality: 100, chromaSubsampling: '4:4:4' })
      .toBuffer();
    const r = await store.add(jpeg);
    if (!r.ok) throw new Error(r.error);
    expect(r.image.bytes).toBeLessThanOrEqual(MAX_IMAGE_STORED_BYTES);
    expect(r.image.bytes).toBeLessThan(jpeg.length);
    expect(r.image.stored).toEqual({ width: 1568, height: 1200 });
  });

  it('drops EXIF, XMP and the ICC profile, and turns the image upright first', async () => {
    const { store, dir, rows } = setup();
    const jpeg = await sharp({
      create: { width: 60, height: 20, channels: 3, background: 'green' },
    })
      .withExif({ IFD0: { ImageDescription: MARKER, Artist: MARKER } })
      .withXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF>${MARKER}</rdf:RDF></x:xmpmeta>`)
      .withIccProfile('p3')
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const before = await sharp(jpeg).metadata();
    expect([before.orientation, before.exif !== undefined, before.xmp !== undefined]).toEqual([
      6,
      true,
      true,
    ]);
    expect(jpeg.includes(MARKER)).toBe(true);
    const r = await store.add(jpeg);
    if (!r.ok) throw new Error(r.error);
    const stored = readFileSync(join(dir, rows()[0]?.path ?? 'missing'));
    const after = await sharp(stored).metadata();
    expect(stored.includes(MARKER)).toBe(false);
    expect(after.exif).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(after.icc).toBeUndefined();
    expect(after.orientation).toBeUndefined();
    expect([after.width, after.height]).toEqual([20, 60]);
    expect(r.image.stored).toEqual({ width: 20, height: 60 });
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
