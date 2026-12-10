import { createElement, type ReactElement } from 'react';
import Markdown, { type Components, type UrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { externalHref } from '../../src/shared/links';

/**
 * Only links get an address, and only web ones (externalHref); every other URL (images,
 * javascript:, data:, relative, app:) becomes empty, so nothing in a reply can load or navigate.
 */
const urlTransform: UrlTransform = (url, key, node) =>
  node.tagName === 'a' && key === 'href' ? (externalHref(url) ?? '') : '';

const components: Components = {
  // A web link opens in a new window, which main denies and sends to the default browser.
  // Any other link is plain text.
  a: ({ href, children }) =>
    href === undefined || href === ''
      ? createElement('span', null, children)
      : createElement('a', { href, target: '_blank', rel: 'noreferrer noopener' }, children),
  // Images never load (remote or data:); the alt text stands in for them.
  img: ({ alt }) => (alt === undefined || alt === '' ? null : createElement('span', null, alt)),
};

/**
 * A tutor reply as Markdown (CommonMark + GFM tables, strikethrough, task lists). Raw HTML in
 * the reply is dropped, never rendered. Renders any prefix of a reply, so it can follow a stream.
 */
export function TutorMarkdown({ text }: { text: string }): ReactElement {
  return createElement(Markdown, {
    remarkPlugins: [remarkGfm],
    skipHtml: true,
    urlTransform,
    components,
    children: text,
  });
}
