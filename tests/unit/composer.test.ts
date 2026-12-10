import { describe, expect, it } from 'vitest';
import { composerKeyAction, type ComposerKey } from '../../src/shared/composer.js';

// Written from the chat-01 entry: Enter sends, Shift+Enter adds a line, blank input does nothing.
const key = (over: Partial<ComposerKey> = {}): ComposerKey => ({
  key: 'Enter',
  shiftKey: false,
  isComposing: false,
  ...over,
});

describe('composerKeyAction', () => {
  it('sends on Enter when there is text', () => {
    expect(composerKeyAction(key(), 'What is cache-aside?')).toBe('send');
    expect(composerKeyAction(key(), 'two\nlines')).toBe('send');
  });

  it('lets Shift+Enter type its newline, with or without text', () => {
    expect(composerKeyAction(key({ shiftKey: true }), 'What is')).toBe('type');
    expect(composerKeyAction(key({ shiftKey: true }), '')).toBe('type');
  });

  it.each(['', ' ', '\n', ' \t\n  ', ' ', ' '])(
    'swallows Enter on blank input %j: no send and no newline',
    (text) => {
      expect(composerKeyAction(key(), text)).toBe('swallow');
    },
  );

  it('leaves Enter to the input method while it is composing', () => {
    expect(composerKeyAction(key({ isComposing: true }), 'かな')).toBe('type');
  });

  it.each(['a', 'Backspace', 'Tab', 'NumpadEnter '])('ignores other keys like %j', (k) => {
    expect(composerKeyAction(key({ key: k }), 'text')).toBe('type');
  });
});
