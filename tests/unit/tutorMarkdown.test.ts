import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TutorMarkdown } from '../../renderer/app/tutorMarkdown.js';

// Written from the chat-06 entry: tutor replies render as Markdown with raw HTML stripped, and
// links only ever point at the web (they open in the default browser, never in the app).
function html(text: string): string {
  return renderToStaticMarkup(createElement(TutorMarkdown, { text }));
}

/** Every element name in rendered HTML, lower-cased. */
function tags(markup: string): string[] {
  return [...markup.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)/g)].map((m) => (m[1] ?? '').toLowerCase());
}

describe('TutorMarkdown', () => {
  it('renders emphasis, headings, lists, code and tables', () => {
    const out = html(
      [
        '## Two kinds',
        '',
        'This is **strong** and *soft* and `inline()`.',
        '',
        '- one',
        '- two',
        '',
        '1. first',
        '',
        '```ts',
        'const a = 1 < 2;',
        '```',
        '',
        '| a | b |',
        '| - | - |',
        '| 1 | 2 |',
        '',
        '~~gone~~',
      ].join('\n'),
    );
    expect(out).toContain('<h2>Two kinds</h2>');
    expect(out).toContain('<strong>strong</strong>');
    expect(out).toContain('<em>soft</em>');
    expect(out).toContain('<code>inline()</code>');
    expect(out).toContain('<ul>');
    expect(out).toContain('<ol>');
    expect(out).toMatch(/<pre><code class="language-ts">const a = 1 &lt; 2;\n<\/code><\/pre>/);
    expect(out).toContain('<table>');
    expect(out).toContain('<td>1</td>');
    expect(out).toContain('<del>gone</del>');
  });

  it('drops raw HTML: no script, iframe, img, style, or event handlers get through', () => {
    const out = html(
      [
        'Before <script>alert(1)</script> after.',
        '',
        '<iframe src="https://evil.example/"></iframe>',
        '',
        '<img src="x" onerror="alert(1)">',
        '',
        '<div onclick="alert(1)">**inside**</div>',
        '',
        'Inline <b onmouseover="alert(1)">bold</b> and <a href="https://example.com">raw a</a>.',
        '',
        '<style>body{display:none}</style>',
      ].join('\n'),
    );
    for (const tag of ['script', 'iframe', 'img', 'div', 'b', 'a', 'style'])
      expect(tags(out)).not.toContain(tag);
    // Inline tags go; the text between them stays, as inert text.
    expect(out).not.toMatch(/onerror|onclick|onmouseover|evil\.example|style|display:none/);
    expect(out).toContain('Before');
    expect(out).toContain('after.');
  });

  it('keeps web links, opening outside the app, and turns every other link into plain text', () => {
    const out = html(
      [
        '[wiki](https://en.wikipedia.org/wiki/Cache)',
        '[plain](http://example.com)',
        '[js](javascript:alert(1))',
        '[data](data:text/html,<script>alert(1)</script>)',
        '[file](file:///etc/passwd)',
        '[app](app://apoco/settings)',
        '[rel](/settings)',
        '[mail](mailto:a@example.com)',
        '<https://autolink.example/>',
      ].join('\n\n'),
    );
    const anchors = [...out.matchAll(/<a [^>]*>/g)].map((m) => m[0]);
    expect(anchors).toEqual([
      '<a href="https://en.wikipedia.org/wiki/Cache" target="_blank" rel="noreferrer noopener">',
      '<a href="http://example.com/" target="_blank" rel="noreferrer noopener">',
      '<a href="https://autolink.example/" target="_blank" rel="noreferrer noopener">',
    ]);
    expect(out).not.toMatch(/javascript:|data:|file:|app:|mailto:|href="\/settings"/);
    for (const label of ['js', 'data', 'file', 'app', 'rel', 'mail']) expect(out).toContain(label);
  });

  it('never loads images: a Markdown image shows its alt text', () => {
    const out = html('![a diagram](https://example.com/d.png) and ![](data:image/png;base64,AAAA)');
    expect(tags(out)).not.toContain('img');
    expect(out).not.toMatch(/example\.com|data:/);
    expect(out).toContain('a diagram');
  });

  it('renders half-finished Markdown from a stream without throwing', () => {
    const reply =
      'Try **this** and `code` then\n\n```py\nprint(1)\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |';
    for (let end = 0; end <= reply.length; end += 1)
      expect(() => html(reply.slice(0, end))).not.toThrow();
    expect(html('Try **thi')).toContain('Try **thi');
  });
});
