import { describe, expect, it } from 'vitest';
import type { MessageView } from '../../src/shared/sessionIpc.js';
import {
  EMPTY_THREAD,
  awaitingReply,
  threadReducer,
  turnErrorText,
  visibleMessages,
  type ThreadAction,
} from '../../src/shared/thread.js';

// The session screen's thread state: events can beat the call that started their turn, and
// the stored thread can arrive after events. Written from the chat-02 entry.

const S = '01J0000000000000000000SESS';
const T = '01J0000000000000000000TURN';
const question: MessageView = {
  id: '01J000000000000000000000Q1',
  role: 'user',
  text: 'Q',
  interrupted: false,
};
const mine: MessageView = {
  id: '01J000000000000000000000M1',
  role: 'user',
  text: 'mine',
  interrupted: false,
};
const reply: MessageView = {
  id: '01J000000000000000000000R1',
  role: 'tutor',
  text: 'Hi there',
  interrupted: false,
};

const run = (...actions: ThreadAction[]) => actions.reduce(threadReducer, EMPTY_THREAD);
const delta = (seq: number, text: string): ThreadAction => ({
  type: 'delta',
  event: { sessionId: S, turnId: T, seq, text },
});
const shown = (s: ReturnType<typeof run>) => s.streaming?.text;
const done = (message = reply): ThreadAction => ({
  type: 'done',
  event: { sessionId: S, turnId: T, message },
});

describe('threadReducer', () => {
  it('appends deltas to the streaming reply, then swaps in the stored message', () => {
    const streaming = run(
      { type: 'sent', message: mine, turnId: T },
      delta(0, 'Hi '),
      delta(1, 'there'),
    );
    expect(streaming.messages).toEqual([mine]);
    expect(streaming.streaming).toMatchObject({ turnId: T, text: 'Hi there', deltas: 2 });
    const finished = threadReducer(streaming, done());
    expect(finished.streaming).toBeNull();
    expect(finished.messages).toEqual([mine, reply]);
  });

  it('a delta that beats the send answer is kept, and the answer does not reset it', () => {
    const s = run(delta(0, 'Hi '), { type: 'sent', message: mine, turnId: T });
    expect(shown(s)).toBe('Hi ');
  });

  it('a turn that already ended is not restarted by a late start, delta or stored turn', () => {
    const s = run(done(), { type: 'started', turnId: T }, delta(0, 'late'), {
      type: 'loaded',
      thread: { messages: [question], turn: { turnId: T, text: 'x', deltas: 1 } },
    });
    expect(s.streaming).toBeNull();
    expect(s.messages).toEqual([question, reply]);
  });

  it('the stored thread keeps messages that arrived by event first, without duplicates', () => {
    const s = run(done(), {
      type: 'loaded',
      thread: { messages: [question, reply], turn: null },
    });
    expect(s.messages).toEqual([question, reply]);
  });

  it('a reopened screen picks up a turn still streaming', () => {
    const s = run(
      {
        type: 'loaded',
        thread: { messages: [question], turn: { turnId: T, text: 'so far ', deltas: 2 } },
      },
      delta(1, 'far '),
      delta(2, 'more'),
    );
    expect(shown(s)).toBe('so far more');
  });

  it('deltas that arrive before the stored thread are not lost or doubled', () => {
    const loaded = (text: string, deltas: number): ThreadAction => ({
      type: 'loaded',
      thread: { messages: [question], turn: { turnId: T, text, deltas } },
    });
    // A window opened mid-stream: delta 2 arrives before the thread that holds 0 and 1.
    expect(shown(run(delta(2, 'C'), loaded('AB', 2)))).toBe('ABC');
    // The thread was read after delta 2 was sent too: it already holds it.
    expect(shown(run(delta(2, 'C'), loaded('ABC', 3)))).toBe('ABC');
    // The window has more than the stored thread: keep its own.
    expect(shown(run(delta(0, 'A'), delta(1, 'B'), loaded('A', 1)))).toBe('AB');
    // A gap waits for the thread rather than showing text out of order.
    expect(shown(run(delta(0, 'A'), delta(2, 'C')))).toBe('A');
    expect(shown(run(delta(0, 'A'), delta(2, 'C'), loaded('AB', 2)))).toBe('ABC');
    // A repeated delta is applied once.
    expect(shown(run(delta(0, 'A'), delta(0, 'A'), delta(1, 'B')))).toBe('AB');
  });

  it('an error ends the turn, says why, and leaves your message waiting for a reply', () => {
    const s = run({ type: 'sent', message: mine, turnId: T }, delta(0, 'par'), {
      type: 'error',
      event: { sessionId: S, turnId: T, kind: 'rate_limit', retryAfter: 7 },
    });
    expect(s.streaming).toBeNull();
    expect(s.problem).toBe('Busy, try again in 7 s.');
    expect(awaitingReply(s)).toBe(true);
    expect(
      threadReducer(s, { type: 'started', turnId: '01J0000000000000000000TRN2' }).problem,
    ).toBeNull();
  });

  it('a 401 that returned your message to the draft takes it out of the thread (key-04)', () => {
    const s = run(
      { type: 'sent', message: mine, turnId: T },
      {
        type: 'error',
        event: {
          sessionId: S,
          turnId: T,
          kind: 'auth',
          unsent: { messageId: mine.id, text: 'mine', draft: 'mine', rev: 1 },
        },
      },
    );
    expect(s.streaming).toBeNull();
    expect(s.messages).toEqual([]);
    expect(awaitingReply(s)).toBe(false);
    expect(s.problem).toContain('back in the reply box');
    // The stored thread, read before the 401 landed, can't bring it back.
    const reloaded = threadReducer(s, {
      type: 'loaded',
      thread: { messages: [question, mine], turn: null },
    });
    expect(reloaded.messages).toEqual([question]);

    // The 401 can beat the send's own answer; that answer doesn't bring it back either.
    const early = run(
      {
        type: 'error',
        event: {
          sessionId: S,
          turnId: T,
          kind: 'auth',
          unsent: { messageId: mine.id, text: 'mine', draft: 'mine', rev: 1 },
        },
      },
      { type: 'sent', message: mine, turnId: T },
    );
    expect(early.messages).toEqual([]);
    expect(early.streaming).toBeNull();
  });

  it('a refused start says why, except answered', () => {
    expect(run({ type: 'refused', error: 'busy' }).problem).toContain('still replying');
    expect(run({ type: 'refused', error: 'no-key' }).problem).toContain('API key');
    expect(run({ type: 'refused', error: 'answered' }).problem).toBeNull();
  });
});

describe('visibleMessages', () => {
  it('hides the first message when it is the pinned question', () => {
    expect(visibleMessages([question, reply], 'Q')).toEqual([reply]);
    expect(visibleMessages([mine, reply], 'Q')).toEqual([mine, reply]);
  });
});

describe('turnErrorText', () => {
  it('says when to retry if Anthropic said', () => {
    expect(turnErrorText('rate_limit')).toBe('Too many requests right now. Try again in a moment.');
    expect(turnErrorText('overloaded')).toContain('overloaded');
    expect(turnErrorText('auth')).toContain('Settings');
  });
});
