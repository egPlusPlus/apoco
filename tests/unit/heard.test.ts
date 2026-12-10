import { describe, expect, it } from 'vitest';
import { MAX_TURN_TEXT } from '../../src/shared/sessionIpc.js';
import { askTranscript, heardAction, withTranscript } from '../../src/shared/voiceMic.js';

// Written from the voice-02b entry: a transcript goes into the composer and is sent after the
// pause unless review-first is on; failures say so; a listen that is over stops the capture.

describe('heardAction', () => {
  it('a chunk with nothing ended yet does nothing', () => {
    expect(heardAction({ ok: true, transcript: null }, false)).toEqual({ kind: 'none' });
  });

  it('a transcript is sent, unless review-first is on', () => {
    const said = { ok: true, transcript: { ok: true, text: 'Yes.' } } as const;
    expect(heardAction(said, false)).toEqual({ kind: 'text', text: 'Yes.', send: true });
    expect(heardAction(said, true)).toEqual({ kind: 'text', text: 'Yes.', send: false });
  });

  it.each(['failed', 'busy'] as const)('a %s transcription says it couldn’t hear that', (error) => {
    expect(heardAction({ ok: true, transcript: { ok: false, error } }, false)).toEqual({
      kind: 'problem',
    });
  });

  it.each(['not-listening', 'replaced', 'too-long', 'malformed'] as const)(
    '%s stops the capture',
    (error) => {
      expect(heardAction({ ok: false, error }, false)).toEqual({ kind: 'stop' });
    },
  );
});

describe('withTranscript', () => {
  it('fills an empty composer, and adds to typed text after a space', () => {
    expect(withTranscript('', 'Yes.')).toBe('Yes.');
    expect(withTranscript('  \n', 'Yes.')).toBe('Yes.');
    expect(withTranscript('I think', 'it misses.')).toBe('I think it misses.');
    expect(withTranscript('I think \n', 'so.')).toBe('I think so.');
  });

  it('never grows past what the composer keeps', () => {
    expect(withTranscript('a'.repeat(MAX_TURN_TEXT - 1), 'More words.')).toHaveLength(
      MAX_TURN_TEXT,
    );
  });
});

describe('askTranscript (Home)', () => {
  it('fills the box, and asks it after the pause unless review-first is on', () => {
    expect(askTranscript({ text: '', asking: false }, 'What is a cache?', true)).toEqual({
      text: 'What is a cache?',
      ask: 'What is a cache?',
    });
    expect(askTranscript({ text: 'So', asking: false }, 'what is a cache?', false)).toEqual({
      text: 'So what is a cache?',
      ask: null,
    });
  });

  it('once a question is being asked, takes no transcript: it would be lost with the screen', () => {
    expect(askTranscript({ text: 'Asked.', asking: true }, 'More words.', true)).toEqual({
      text: 'Asked.',
      ask: null,
    });
  });
});
