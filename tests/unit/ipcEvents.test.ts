import { describe, expect, it } from 'vitest';
import { appWindowsSink, type EventTarget } from '../../src/main/ipcEvents.js';

// Turn events outlive the window that started the turn (it can be closed and another opened),
// so they go to every live app window, and never to a window on another origin.

function target(url: string, options: { destroyed?: boolean; throws?: boolean } = {}) {
  const sent: { channel: string; payload: unknown }[] = [];
  const t: EventTarget = {
    isDestroyed: () => options.destroyed === true,
    getURL: () => url,
    send: (channel, payload) => {
      if (options.throws === true) throw new Error('gone');
      sent.push({ channel, payload });
    },
  };
  return { t, sent };
}

describe('appWindowsSink', () => {
  it('sends to every live app window, and to nothing else', () => {
    const first = target('app://apoco/');
    const second = target('app://apoco/index.html');
    const closed = target('app://apoco/', { destroyed: true });
    const foreign = target('https://evil.example/');
    const lookalike = target('app://apocox/');
    const sink = appWindowsSink(() => [first.t, closed.t, foreign.t, lookalike.t, second.t]);

    sink.send('turn:delta', { n: 1 });

    expect(first.sent).toEqual([{ channel: 'turn:delta', payload: { n: 1 } }]);
    expect(second.sent).toEqual([{ channel: 'turn:delta', payload: { n: 1 } }]);
    expect([closed.sent, foreign.sent, lookalike.sent]).toEqual([[], [], []]);
  });

  it('a window that fails mid-send, or a failing list, never throws or stops the others', () => {
    const broken = target('app://apoco/', { throws: true });
    const fine = target('app://apoco/');
    expect(() => {
      appWindowsSink(() => [broken.t, fine.t]).send('turn:done', {});
    }).not.toThrow();
    expect(fine.sent).toHaveLength(1);
    expect(() => {
      appWindowsSink(() => {
        throw new Error('no list');
      }).send('turn:done', {});
    }).not.toThrow();
  });
});
