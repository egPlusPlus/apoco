import type { BetaImageBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { ulid } from 'ulid';
import { z } from 'zod';
import {
  IMAGE_MIMES,
  MAX_IMAGE_EDGE,
  MAX_IMAGE_INPUT_BYTES,
  MAX_IMAGE_STORED_BYTES,
  sniffImage,
  type AttachmentError,
  type ImageMime,
} from '../../shared/attachmentIpc.js';
import type { Db } from '../db/db.js';
import { perApp } from '../features.js';

/** More pixels than this, by the image's own header, and it is never decoded (decompression bombs). */
export const MAX_INPUT_PIXELS = 40_000_000;

/** The file extension each type is stored under. */
function extension(mime: ImageMime): string {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
  }
}

/** Re-encodes in the image's own type; `quality` applies to JPEG and WebP only. */
function encode(image: sharp.Sharp, mime: ImageMime, quality: number): sharp.Sharp {
  switch (mime) {
    case 'image/png':
      return image.png({ compressionLevel: 9 });
    case 'image/jpeg':
      return image.jpeg({ quality });
    case 'image/webp':
      return image.webp({ quality });
    case 'image/gif':
      return image.gif();
  }
}

const lossy = (mime: ImageMime) => mime === 'image/jpeg' || mime === 'image/webp';

/**
 * What is tried, in order, until the stored bytes fit MAX_IMAGE_STORED_BYTES: a lower quality
 * first (JPEG and WebP), then a shorter long edge. Past the last, the image is refused.
 */
const ATTEMPTS: readonly { readonly edge: number; readonly quality: number }[] = [
  { edge: MAX_IMAGE_EDGE, quality: 80 },
  { edge: MAX_IMAGE_EDGE, quality: 60 },
  { edge: 1280, quality: 60 },
  { edge: 1024, quality: 60 },
  { edge: 768, quality: 50 },
];

export interface Dims {
  readonly width: number;
  readonly height: number;
}

export interface StoredImage {
  readonly id: string;
  readonly mime: ImageMime;
  readonly bytes: number;
  /** As received, and as stored (at most MAX_IMAGE_EDGE on the long edge). */
  readonly input: Dims;
  readonly stored: Dims;
  /** The same bytes were already stored: their row was reused, nothing was written. */
  readonly deduped: boolean;
}

export type AddOutcome =
  | { readonly ok: true; readonly image: StoredImage }
  | { readonly ok: false; readonly error: AttachmentError };

/** The row as read back. The file name is rebuilt from the checked hash, never from `path`. */
const Row = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mime: z.enum(IMAGE_MIMES),
});

/**
 * The attachments folder and table (architecture "attachments"): images checked by their bytes,
 * decoded only if their header's size is sane, resized and re-encoded in their own format (which
 * also drops EXIF and other metadata), then stored owner-only as attachments/<sha256>.<ext>.
 */
export class AttachmentStore {
  private readonly folder: string;

  constructor(
    private readonly db: Db,
    dataDir: string,
  ) {
    this.folder = join(dataDir, 'attachments');
  }

  async add(bytes: Uint8Array): Promise<AddOutcome> {
    if (bytes.byteLength > MAX_IMAGE_INPUT_BYTES) return { ok: false, error: 'too-large' };
    const mime = sniffImage(bytes);
    if (mime === null) return { ok: false, error: 'unsupported' };
    let input: Dims;
    try {
      // Reads the header only; the pixel limit is checked here so a bomb is never decoded.
      const meta = await sharp(bytes, { limitInputPixels: false }).metadata();
      input = { width: meta.width, height: meta.height };
    } catch {
      return { ok: false, error: 'unsupported' };
    }
    if (input.width * input.height > MAX_INPUT_PIXELS)
      return { ok: false, error: 'too-many-pixels' };
    const out = await this.fit(bytes, mime);
    if (out === 'unsupported' || out === 'too-large') return { ok: false, error: out };
    const sha = createHash('sha256').update(out.data).digest('hex');
    const stored = { width: out.info.width, height: out.info.height };
    try {
      await this.write(sha, mime, out.data);
      const { id, deduped } = this.record(sha, mime, out.data.byteLength);
      return { ok: true, image: { id, mime, bytes: out.data.byteLength, input, stored, deduped } };
    } catch {
      return { ok: false, error: 'storage-failed' };
    }
  }

  /**
   * Decodes (the first frame only), turns it upright by its EXIF orientation, resizes and
   * re-encodes it, which drops EXIF, XMP and ICC, until it fits MAX_IMAGE_STORED_BYTES.
   */
  private async fit(
    bytes: Uint8Array,
    mime: ImageMime,
  ): Promise<{ data: Buffer; info: sharp.OutputInfo } | 'unsupported' | 'too-large'> {
    const options = { limitInputPixels: MAX_INPUT_PIXELS, pages: 1, failOn: 'error' } as const;
    // PNG and GIF ignore quality: only the steps that change the edge are worth trying.
    const attempts = ATTEMPTS.filter(
      (a, i) => lossy(mime) || i === 0 || a.edge !== ATTEMPTS[i - 1]?.edge,
    );
    try {
      for (const { edge, quality } of attempts) {
        const resized = sharp(bytes, options)
          .rotate()
          .resize(edge, edge, { fit: 'inside', withoutEnlargement: true });
        const out = await encode(resized, mime, quality).toBuffer({ resolveWithObject: true });
        if (out.data.byteLength <= MAX_IMAGE_STORED_BYTES) return out;
      }
    } catch {
      return 'unsupported';
    }
    return 'too-large';
  }

  /** The stored image as a data: URL, or null when the id is unknown or its file is gone. */
  async dataUrl(id: string): Promise<string | null> {
    const found = this.locate(id);
    if (found === null) return null;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- attachments/<checked sha>.<fixed ext>
    const data = await readFile(found.file).catch(() => null);
    return data === null ? null : `data:${found.mime};base64,${data.toString('base64')}`;
  }

  /** The image block the tutor is sent for this attachment, or null if it can't be read. */
  imageBlock(id: string): BetaImageBlockParam | null {
    const found = this.locate(id);
    if (found === null) return null;
    let data: Buffer;
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- attachments/<checked sha>.<fixed ext>
      data = readFileSync(found.file);
    } catch {
      return null;
    }
    const source = {
      type: 'base64',
      media_type: found.mime,
      data: data.toString('base64'),
    } as const;
    return { type: 'image', source };
  }

  private locate(id: string): { file: string; mime: ImageMime } | null {
    const parsed = Row.safeParse(
      this.db.prepare('SELECT sha256, mime FROM attachments WHERE id = ?').get(id),
    );
    if (!parsed.success) return null;
    const { sha256, mime } = parsed.data;
    return { file: join(this.folder, `${sha256}.${extension(mime)}`), mime };
  }

  /** Content-addressed: a file already there has these bytes, so it is left as it is. */
  private async write(sha: string, mime: ImageMime, data: Buffer): Promise<void> {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the data folder's attachments/
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    const file = join(this.folder, `${sha}.${extension(mime)}`);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- attachments/<sha>.<fixed ext>
    if ((await stat(file).catch(() => null))?.isFile() === true) return;
    const temp = `${file}.${ulid()}.tmp`;
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- a fresh name beside it
      await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- the same two names
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  private record(sha: string, mime: ImageMime, bytes: number): { id: string; deduped: boolean } {
    return this.db.transaction(() => {
      const existing = z
        .object({ id: z.string() })
        .optional()
        .parse(this.db.prepare('SELECT id FROM attachments WHERE sha256 = ?').get(sha));
      if (existing !== undefined) return { id: existing.id, deduped: true };
      const id = ulid();
      this.db
        .prepare('INSERT INTO attachments (id, sha256, mime, path, bytes) VALUES (?, ?, ?, ?, ?)')
        .run(id, sha, mime, `attachments/${sha}.${extension(mime)}`, bytes);
      return { id, deduped: false };
    })();
  }
}

/** The app's attachments folder, shared by the attachments feature and turns (image blocks). */
export const appAttachments = perApp((app) => new AttachmentStore(app.db, app.dataDir));
