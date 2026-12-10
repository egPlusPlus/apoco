import { createElement, memo, type ReactElement } from 'react';
import Markdown, { type Components, type UrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { externalHref } from '../../src/shared/links';

/**
 * Only links get an address, and only web ones (externalHref); every other URL (images,
 * javascript:, data:, relative, app:) becomes empty, so nothing in a reply can load or navigate.
 */
const urlTransform: UrlTransform = (url, key, node) =>
  node.tagName === 'a' && key === 'href' ? (externalHref(url) ?? '') : '';

/**
 * Opens a web link in a new window, which main always denies and sends to the default browser.
 * (Typed here: this file also compiles for unit tests, without the DOM library.)
 */
function openLink(href: string): void {
  (globalThis as unknown as { open(url: string, target: string, features: string): unknown }).open(
    href,
    '_blank',
    'noopener,noreferrer',
  );
}

/**
 * How the elements render, built once. A web link opens through openLink whatever modifier the
 * click had, or on a middle click (Alt+click would otherwise download it into the app); any
 * other link is plain text.
 */
const components: Components = {
  a: ({ href, children }) =>
    href === undefined || href === ''
      ? createElement('span', null, children)
      : createElement(
          'a',
          {
            href,
            // The title shows the real destination on hover, whatever the link's text says.
            title: href,
            target: '_blank',
            rel: 'noreferrer noopener',
            onClick: (event: { preventDefault(): void }) => {
              event.preventDefault();
              openLink(href);
            },
            // A middle click, the other way to open a link.
            onAuxClick: (event: { button: number; preventDefault(): void }) => {
              if (event.button !== 1) return;
              event.preventDefault();
              openLink(href);
            },
          },
          children,
        ),
  // Images never load (remote or data:); the alt text stands in for them.
  img: ({ alt }) => (alt === undefined || alt === '' ? null : createElement('span', null, alt)),
};

/** The part of a Markdown syntax tree node this file reads. */
interface MdNode {
  type: string;
  children?: MdNode[];
}

/**
 * A remark step that turns every raw HTML node into a text node holding the same characters, so
 * `List<T>` or `<div>` in a reply shows as written and is never parsed or rendered as HTML.
 */
function htmlAsText() {
  const walk = (node: MdNode): void => {
    for (const child of node.children ?? []) {
      if (child.type === 'html') child.type = 'text';
      else walk(child);
    }
  };
  return walk;
}

/** The part of an HTML syntax tree node this file reads. */
interface HNode {
  type: string;
  properties?: Record<string, unknown>;
  children?: HNode[];
}

const FOOTNOTE_LABEL = 'footnote-label';

/**
 * A rehype step that puts `prefix` on the footnote section's label id, which remark-rehype's
 * clobberPrefix leaves out. So no two replies share an id. (The footnote marks that refer to it
 * are in-page links, which render as plain text.)
 */
function prefixFootnoteLabel(prefix: string) {
  const walk = (node: HNode): void => {
    if (node.properties?.['id'] === FOOTNOTE_LABEL) node.properties['id'] = prefix + FOOTNOTE_LABEL;
    for (const child of node.children ?? []) walk(child);
  };
  return walk;
}

/**
 * A tutor reply as Markdown (CommonMark + GFM tables, strikethrough, footnotes). Raw HTML in the
 * reply shows as text, never rendered (htmlAsText; skipHtml drops anything left as a backstop).
 * `id` (the message's) prefixes footnote ids, so replies on one page don't share them. Renders
 * any prefix of a reply, so it can follow a stream. Its props are two strings, and it's
 * memoized on them: a reply re-parses only when its own text changes, not on every delta of
 * another one.
 */
export const TutorMarkdown = memo(function TutorMarkdown({
  text,
  id,
}: {
  text: string;
  id: string;
}): ReactElement {
  return createElement(Markdown, {
    remarkPlugins: [remarkGfm, htmlAsText],
    remarkRehypeOptions: { clobberPrefix: `${id}-` },
    rehypePlugins: [[prefixFootnoteLabel, `${id}-`]],
    skipHtml: true,
    urlTransform,
    components,
    children: text,
  });
});
