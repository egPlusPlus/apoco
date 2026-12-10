// @vitest-environment happy-dom
import { act, createElement, useState, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type * as ReactMarkdown from 'react-markdown';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TutorMarkdown } from '../../renderer/app/tutorMarkdown.js';

// From the chat-06 re-review: every streamed delta re-parsed every tutor reply on screen (with a
// 20k reply above, 11.7 s of blocked main thread during one stream). A reply whose text hasn't
// changed must not render again when the thread does.

/** Every text react-markdown parsed, in order: the real Markdown, counted. */
const parsed = vi.hoisted(() => [] as string[]);
vi.mock('react-markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactMarkdown>();
  const Counted = (options: ReactMarkdown.Options) => {
    parsed.push(options.children ?? '');
    return actual.default(options);
  };
  return { ...actual, default: Counted };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Container = Parameters<typeof createRoot>[0];
const doc = (globalThis as unknown as { document: { createElement(tag: string): Container } })
  .document;

const unmounts: (() => void)[] = [];
afterEach(() => {
  for (const unmount of unmounts.splice(0)) act(unmount);
});

/** A thread: one past reply, and a streaming one whose text the test grows a delta at a time. */
function mountThread(past: string) {
  let addDelta: (delta: string) => void = () => undefined;
  function Thread(): ReactElement {
    const [streaming, setStreaming] = useState('');
    addDelta = (delta) => {
      setStreaming((text) => text + delta);
    };
    return createElement(
      'ol',
      null,
      createElement(TutorMarkdown, { text: past, id: '01PAST' }),
      createElement(TutorMarkdown, { text: streaming, id: '01TURN' }),
    );
  }
  const root = createRoot(doc.createElement('div'));
  act(() => {
    root.render(createElement(Thread));
  });
  unmounts.push(() => {
    root.unmount();
  });
  return {
    delta: (text: string) => {
      act(() => {
        addDelta(text);
      });
    },
  };
}

describe('TutorMarkdown while a reply streams', () => {
  it('renders a past reply once, however many deltas arrive', () => {
    const past = '## Earlier\n\nA **long** reply. '.repeat(200);
    const thread = mountThread(past);
    for (const word of ['Before ', 'we ', 'go ', '**further**', ', what?']) thread.delta(word);
    expect(parsed.filter((text) => text === past)).toHaveLength(1);
    // The streaming reply itself follows every delta.
    expect(parsed.filter((text) => text !== past)).toEqual([
      '',
      'Before ',
      'Before we ',
      'Before we go ',
      'Before we go **further**',
      'Before we go **further**, what?',
    ]);
  });
});
