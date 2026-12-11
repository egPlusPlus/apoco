import { describe, expect, it } from 'vitest';
import { invalidMessages } from './helpers/fakeAnthropic.js';

describe('the fake API’s image rules', () => {
  const user = (content: unknown[]) => ({ messages: [{ role: 'user', content }] });
  const ok = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
  };
  it('accepts a base64 image of a supported type in a user turn, and nothing else', () => {
    expect(invalidMessages(user([ok, { type: 'text', text: 'hi' }]))).toBeUndefined();
    for (const bad of [
      { ...ok, source: { ...ok.source, media_type: 'image/svg+xml' } },
      { ...ok, source: { type: 'url', url: 'https://example.com/a.png' } },
      { ...ok, source: { ...ok.source, data: 'not base64!' } },
      { ...ok, extra: 1 },
    ])
      expect(invalidMessages(user([bad]))).toBe('messages: invalid image block');
    expect(
      invalidMessages({
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: [ok] },
        ],
      }),
    ).toBe('messages: invalid image block');
  });
});

describe('the fake API’s size limits (chat-05 review)', () => {
  const image = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
  };
  it('refuses more than 100 images, or a body over 32 MB', () => {
    const user = (content: unknown[]) => ({ messages: [{ role: 'user', content }] });
    expect(
      invalidMessages(user([...Array<unknown>(100).fill(image), { type: 'text', text: 'q' }])),
    ).toBeUndefined();
    expect(invalidMessages(user(Array<unknown>(101).fill(image)))).toBe(
      'messages: too many images',
    );
    const big = { ...image, source: { ...image.source, data: 'A'.repeat(32 * 1024 * 1024) } };
    expect(invalidMessages(user([big]))).toBe('request: too large');
  });
});
