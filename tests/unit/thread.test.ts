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
const delta = (text: string): ThreadAction => ({
  type: 'delta',
  event: { sessionId: S, turnId: T, text },
});
const done = (message = reply): ThreadAction => ({
  type: 'done',
  event: { sessionId: S, turnId: T, message },
});

describe('threadReducer', () => {
  it('appends deltas to the streaming reply, then swaps in the stored message', () => {
    const streaming = run({ type: 'sent', message: mine, turnId: T }, delta('Hi '), delta('there'));
    expect(streaming.messages).toEqual([mine]);
    expect(streaming.streaming).toEqual({ turnId: T, text: 'Hi there' });
    const finished = threadReducer(streaming, done());
    expect(finished.streaming).toBeNull();
    expect(finished.messages).toEqual([mine, reply]);
  });

  it('a delta that beats the send answer is kept, and the answer does not reset it', () => {
    const s = run(delta('Hi '), { type: 'sent', message: mine, turnId: T });
    expect(s.streaming).toEqual({ turnId: T, text: 'Hi ' });
  });

  it('a turn that already ended is not restarted by a late start, delta or stored turn', () => {
    const s = run(done(), { type: 'started', turnId: T }, delta('late'), {
      type: 'loaded',
      thread: { messages: [question], turn: { turnId: T, text: 'x' } },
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
      { type: 'loaded', thread: { messages: [question], turn: { turnId: T, text: 'so far ' } } },
      delta('more'),
    );
    expect(s.streaming).toEqual({ turnId: T, text: 'so far more' });
  });

  it('an error ends the turn, says why, and leaves your message waiting for a reply', () => {
    const s = run({ type: 'sent', message: mine, turnId: T }, delta('par'), {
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
