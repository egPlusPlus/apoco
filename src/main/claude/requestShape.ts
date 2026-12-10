import { z } from 'zod';
import { IMAGE_MIMES } from '../../shared/attachmentIpc.js';

// What the real Messages API refuses in a request's messages, for the fakes that stand in for it
// (tests/unit/helpers/fakeAnthropic.ts, and the scripted transport e2e runs use), so a request
// they accept is one Anthropic would too.

const Block = z.looseObject({ type: z.string(), text: z.unknown().optional() });
const Messages = z.array(
  z.object({ role: z.string(), content: z.union([z.string(), z.array(Block)]) }),
);
const ImageBlock = z.strictObject({
  type: z.literal('image'),
  source: z.strictObject({
    type: z.literal('base64'),
    media_type: z.enum(IMAGE_MIMES),
    data: z.base64().min(4),
  }),
});

/** The API's request size limit, and the most images one request may hold. */
export const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
export const MAX_REQUEST_IMAGES = 100;

/**
 * Why the API would refuse this request: a body over 32 MB, more than 100 images, an empty or
 * whitespace-only text block, an empty content list, two turns in a row from the same role, or
 * an image block that isn't base64 of a supported type in a user turn. Undefined when it is fine.
 */
export function invalidMessages(body: Record<string, unknown>): string | undefined {
  if (JSON.stringify(body).length > MAX_REQUEST_BYTES) return 'request: too large';
  const parsed = Messages.safeParse(body['messages']);
  if (!parsed.success) return 'messages: not a list of messages';
  const images = parsed.data.flatMap((m) =>
    typeof m.content === 'string' ? [] : m.content.filter((b) => b.type === 'image'),
  );
  if (images.length > MAX_REQUEST_IMAGES) return 'messages: too many images';
  let previous: string | undefined;
  for (const m of parsed.data) {
    if (m.role === previous) return 'messages: roles must alternate';
    previous = m.role;
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    if (blocks.length === 0) return 'messages: empty content';
    for (const b of blocks) {
      if (b.type === 'text' && (typeof b.text !== 'string' || b.text.trim() === ''))
        return 'messages: text content blocks must contain non-whitespace text';
      if (b.type === 'image' && (m.role !== 'user' || !ImageBlock.safeParse(b).success))
        return 'messages: invalid image block';
    }
  }
  return undefined;
}

/** The image blocks of the last message, decoded: what a fake can check the size of. */
export function lastImages(body: Record<string, unknown>): { mime: string; bytes: Buffer }[] {
  const last = Messages.safeParse(body['messages']).data?.at(-1)?.content;
  if (!Array.isArray(last)) return [];
  return last.flatMap((b) => {
    const image = ImageBlock.safeParse(b);
    return image.success
      ? [
          {
            mime: image.data.source.media_type,
            bytes: Buffer.from(image.data.source.data, 'base64'),
          },
        ]
      : [];
  });
}
