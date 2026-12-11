import { describe, expect, it } from 'vitest';
import { composerKeyAction, type ComposerKey } from '../../src/shared/composer.js';
import {
  MAX_TURN_TEXT,
  composerReducer,
  composerStart,
  fitDraft,
  lengthNote,
  questionTooLong,
  type ComposerAction,
  type ComposerState,
} from '../../src/shared/sessionIpc.js';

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

// key-04: a 401 puts the sent message back in the reply box. Written from the review of PR #16.
describe('composerReducer', () => {
  const run = (start: ComposerState, ...actions: ComposerAction[]) =>
    actions.reduce(composerReducer, start);
  const restored = (draft = 'SENT', rev = 1): ComposerAction => ({
    type: 'restored',
    unsent: { text: 'SENT', draft, rev },
  });

  it('a send that main stored clears the box', () => {
    const s = run(
      composerStart(''),
      { type: 'typed', text: 'SENT', restores: 0 },
      { type: 'sending', value: 'SENT' },
      { type: 'sendDone', sent: true },
    );
    expect(s.text).toBe('');
    expect(s.sending).toBeNull();
  });

  it('a send that main stored clears only what was sent: what came after stays', () => {
    // A slow voice send: a second utterance lands in the box before main answers.
    const s = run(
      composerStart(''),
      { type: 'typed', text: 'First answer.', restores: 0 },
      { type: 'sending', value: 'First answer.' },
      { type: 'typed', text: 'First answer. And a second thought.', restores: 0 },
      { type: 'sendDone', sent: true },
    );
    expect(s.text).toBe('And a second thought.');
    // Text that no longer starts with what was sent (edited meanwhile) is kept whole.
    const edited = run(
      composerStart('Sent'),
      { type: 'sending', value: 'Sent' },
      { type: 'typed', text: 'Rewritten', restores: 0 },
      { type: 'sendDone', sent: true },
    );
    expect(edited.text).toBe('Rewritten');
  });

  it('a send main refused keeps the text', () => {
    const s = run(
      composerStart('SENT'),
      { type: 'sending', value: 'SENT' },
      { type: 'sendDone', sent: false },
    );
    expect(s.text).toBe('SENT');
  });

  it('a restore keeps what was typed since, unsaved, after the message', () => {
    const s = run(
      composerStart(''),
      { type: 'sending', value: 'SENT' },
      { type: 'sendDone', sent: true },
      { type: 'typed', text: 'typed meanwhile', restores: 0 },
      restored(),
    );
    expect(s.text).toBe('SENT\n\ntyped meanwhile');
    expect(s.rev).toBe(1);
  });

  // bug-013: a key pressed after the restore but before the box re-rendered reports the box's
  // old text (without the message). It must add to the restored draft, not replace it.
  it('a key typed into the box as it was before a restore keeps the message', () => {
    const s = run(
      composerStart(''),
      { type: 'sending', value: 'SENT' },
      { type: 'sendDone', sent: true },
      { type: 'typed', text: 'typed meanwhile', restores: 0 },
      restored(),
      { type: 'typed', text: 'typed meanwhiles', restores: 0 },
    );
    expect(s.text).toBe('SENT\n\ntyped meanwhiles');
    expect(s.rev).toBe(1);
    // Once the box shows the restored text, what it reports is the whole text.
    expect(run(s, { type: 'typed', text: 'SENT\n\nedited', restores: 1 }).text).toBe(
      'SENT\n\nedited',
    );
  });

  it('a stale key after a restore that beat the send’s answer keeps the message once', () => {
    const s = run(
      composerStart('SENT'),
      { type: 'sending', value: 'SENT' },
      { type: 'typed', text: 'SENT more', restores: 0 },
      restored(),
      { type: 'typed', text: 'SENT more!', restores: 0 },
      { type: 'sendDone', sent: true },
    );
    expect(s.text).toBe('SENT\n\nmore!');
  });

  it('a stale key that empties the box leaves main’s draft', () => {
    const s = run(
      composerStart(''),
      { type: 'typed', text: 'x', restores: 0 },
      restored('SENT\n\nfrom elsewhere'),
      { type: 'typed', text: '', restores: 0 },
    );
    expect(s.text).toBe('SENT\n\nfrom elsewhere');
  });

  it('does not repeat what main already saved and merged', () => {
    const s = run(
      composerStart(''),
      { type: 'typed', text: 'typed meanwhile', restores: 0 },
      restored('SENT\n\ntyped meanwhile'),
    );
    expect(s.text).toBe('SENT\n\ntyped meanwhile');
  });

  it('with nothing typed takes main’s draft as it is', () => {
    expect(run(composerStart(''), restored('SENT\n\nfrom elsewhere')).text).toBe(
      'SENT\n\nfrom elsewhere',
    );
  });

  it('a restore that beats the send’s own answer is not cleared by it, nor doubled', () => {
    const s = run(composerStart('SENT'), { type: 'sending', value: 'SENT' }, restored(), {
      type: 'sendDone',
      sent: true,
    });
    expect(s.text).toBe('SENT');
    // Typed onto the end while it was sending: kept once, after the message.
    const typed = run(
      composerStart('SENT'),
      { type: 'sending', value: 'SENT' },
      { type: 'typed', text: 'SENT more', restores: 0 },
      restored(),
      { type: 'sendDone', sent: true },
    );
    expect(typed.text).toBe('SENT\n\nmore');
  });

  it('cuts a merged draft to the limit and says so', () => {
    const s = run(
      composerStart(''),
      { type: 'typed', text: 'x', restores: 0 },
      {
        type: 'restored',
        unsent: { text: 'L'.repeat(MAX_TURN_TEXT), draft: 'L'.repeat(MAX_TURN_TEXT), rev: 2 },
      },
    );
    expect(s.text).toHaveLength(MAX_TURN_TEXT);
    expect(s.truncated).toBe(true);
    expect(s.rev).toBe(2);
  });

  it('starts from the session’s draft and revision', () => {
    expect(composerStart('d', 3)).toMatchObject({ text: 'd', rev: 3 });
    expect(composerStart('d')).toMatchObject({ rev: 0 });
  });
});
