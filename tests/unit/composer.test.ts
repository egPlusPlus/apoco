import { describe, expect, it } from 'vitest';
import { composerKeyAction, type ComposerKey } from '../../src/shared/composer.js';
import { fitDraft, lengthNote, questionTooLong } from '../../src/shared/sessionIpc.js';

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

describe('the 20,000 character limit', () => {
  it('counts quietly only near the limit', () => {
    expect(lengthNote(0)).toBeUndefined();
    expect(lengthNote(18_999)).toBeUndefined();
    expect(lengthNote(19_000)).toBe('19,000 / 20,000');
    expect(lengthNote(20_000)).toBe('20,000 / 20,000');
  });

  it('measures a question as main does, after trimming', () => {
    expect(questionTooLong('x'.repeat(20_000))).toBe(false);
    expect(questionTooLong(`  ${'x'.repeat(20_000)}\n`)).toBe(false);
    expect(questionTooLong('x'.repeat(20_001))).toBe(true);
  });

  it('keeps a draft whole up to the limit and its first 20,000 characters past it', () => {
    expect(fitDraft(' a \n')).toEqual({ draft: ' a \n', truncated: false });
    expect(fitDraft('y'.repeat(20_000))).toEqual({ draft: 'y'.repeat(20_000), truncated: false });
    expect(fitDraft('y'.repeat(20_003))).toEqual({ draft: 'y'.repeat(20_000), truncated: true });
  });
});
