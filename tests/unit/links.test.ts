import { describe, expect, it } from 'vitest';
import { externalHref } from '../../src/shared/links.js';

// Written from the chat-06 entry: links in tutor replies open in the default browser, and only
// web links do. Both the renderer (what becomes a link) and main (what it will open) use this.
describe('externalHref', () => {
  it.each([
    ['https://en.wikipedia.org/wiki/Cache', 'https://en.wikipedia.org/wiki/Cache'],
    ['http://example.com', 'http://example.com/'],
    ['HTTPS://Example.com/a?b=c#d', 'https://example.com/a?b=c#d'],
  ])('keeps the web link %s', (raw, href) => {
    expect(externalHref(raw)).toBe(href);
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    ' javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'app://apoco/settings',
    'mailto:someone@example.com',
    'ftp://example.com/file',
    'about:blank',
    '/settings',
    '#top',
    '//example.com/x',
    'example.com',
    '',
    'https://user:pass@example.com/',
    'https://user@example.com/',
  ])('refuses %j', (raw) => {
    expect(externalHref(raw)).toBeUndefined();
  });
});
