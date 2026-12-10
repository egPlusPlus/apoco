import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TutorMarkdown } from '../../renderer/app/tutorMarkdown.js';

// Written from the chat-06 entry: tutor replies render as Markdown with raw HTML stripped, and
// links only ever point at the web (they open in the default browser, never in the app). Raw
// HTML is never rendered as HTML; it shows as the text it is (review of PR #15: dropping it lost
// ordinary text like List<T>).
function html(text: string, id = 'm1'): string {
  return renderToStaticMarkup(
    createElement(TutorMarkdown, { text, id, openLink: () => undefined }),
  );
}

/** Any element in rendered HTML that carries an event handler, style or src attribute. */
const RISKY_ATTRIBUTE = /<[a-zA-Z][^>]*\s(on[a-z]+|style|src|srcdoc|formaction)=/;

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

  it('never renders raw HTML: no script, iframe, img, style, or event handlers get through', () => {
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
    expect(out).not.toMatch(RISKY_ATTRIBUTE);
    // It shows as the text it is, escaped.
    expect(out).toContain('Before &lt;script&gt;alert(1)&lt;/script&gt; after.');
    expect(out).toContain('&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt;');
  });

  it('shows HTML-looking text as text instead of losing it', () => {
    expect(html('Use List<T> for generics')).toBe('<p>Use List&lt;T&gt; for generics</p>');
    expect(html('a<b> c')).toBe('<p>a&lt;b&gt; c</p>');
    expect(html('<div>x</div>')).toBe('&lt;div&gt;x&lt;/div&gt;');
    expect(html('<!-- c -->')).toBe('&lt;!-- c --&gt;');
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
    // Each shows its real, normalized destination on hover.
    expect(anchors).toEqual([
      '<a href="https://en.wikipedia.org/wiki/Cache" title="https://en.wikipedia.org/wiki/Cache" target="_blank" rel="noreferrer noopener">',
      '<a href="http://example.com/" title="http://example.com/" target="_blank" rel="noreferrer noopener">',
      '<a href="https://autolink.example/" title="https://autolink.example/" target="_blank" rel="noreferrer noopener">',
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

  it('gives footnotes in different replies different ids', () => {
    const reply = 'A claim.[^1]\n\n[^1]: The source.';
    const ids = (out: string) => [...out.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    const first = ids(html(reply, '01JA'));
    const second = ids(html(reply, '01JB'));
    expect(first.length).toBeGreaterThan(0);
    expect(first.filter((id) => second.includes(id))).toEqual([]);
    // In-page links are not web links: the footnote mark is plain text, so the window's URL
    // never changes.
    expect(html(reply, '01JA')).not.toMatch(/href="#/);
  });

  it('renders half-finished Markdown from a stream without throwing', () => {
    const reply =
      'Try **this** and `code` then\n\n```py\nprint(1)\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |';
    for (let end = 0; end <= reply.length; end += 1)
      expect(() => html(reply.slice(0, end))).not.toThrow();
    expect(html('Try **thi')).toContain('Try **thi');
  });
});
