import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  KeyRemoveResultSchema,
  KeyStatusSchema,
  KeyTestResultSchema,
  NoPayloadSchema,
} from '../../src/shared/ipc.js';
import {
  KEY_STATUS_TIMEOUT_MS,
  mainArea,
  takePushedStatus,
  takeStatusAnswer,
  watchKeyPushes,
  watchKeyStatus,
  type KeyView,
} from '../../src/shared/keyGate.js';

// Written from the key-02 entry: with no valid key every screen except Settings shows the gate.
const VIEWS: { name: string; view: KeyView; valid: boolean }[] = [
  { name: 'ok', view: { kind: 'known', status: { state: 'ok', last4: 'WXYZ' } }, valid: true },
  { name: 'missing', view: { kind: 'known', status: { state: 'missing' } }, valid: false },
  {
    name: 'invalid',
    view: { kind: 'known', status: { state: 'invalid', last4: 'WXYZ' } },
    valid: false,
  },
  { name: 'no bridge', view: { kind: 'no-bridge' }, valid: false },
];

const OK = { state: 'ok', last4: 'WXYZ' } as const;

describe('mainArea', () => {
  it.each(VIEWS)('$name: gates other screens unless the key is valid', ({ view, valid }) => {
    expect(mainArea(view, false)).toBe(valid ? 'screen' : 'gate');
  });

  it.each([...VIEWS, { name: 'loading', view: { kind: 'loading' } as const }])(
    '$name: never gates Settings',
    ({ view }) => {
      expect(mainArea(view, true)).toBe('screen');
    },
  );

  it('waits for main before deciding, so neither a screen nor the gate flashes', () => {
    expect(mainArea({ kind: 'loading' }, false)).toBe('wait');
  });
});

describe('key:test and key:remove schemas', () => {
  it('take no payload', () => {
    expect(NoPayloadSchema.safeParse(undefined).success).toBe(true);
    for (const bad of [null, '', 'sk-ant-fake', {}, 0]) {
      expect(NoPayloadSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('refuse a stray field, so nothing extra (the key, say) crosses IPC', () => {
    expect(KeyStatusSchema.safeParse({ ...OK, key: 'x' }).success).toBe(false);
    expect(KeyTestResultSchema.safeParse({ ok: true, status: OK, key: 'x' }).success).toBe(false);
    expect(
      KeyTestResultSchema.safeParse({ ok: false, error: 'rejected', status: OK, key: 'x' }).success,
    ).toBe(false);
    expect(
      KeyRemoveResultSchema.safeParse({ ok: true, status: { state: 'missing' }, key: 'x' }).success,
    ).toBe(false);
  });

  it('never report a successful removal with a key still in place', () => {
    expect(KeyRemoveResultSchema.safeParse({ ok: true, status: OK }).success).toBe(false);
  });
});

/** What the renderer passes: the strict schema's parse. */
const parse = (raw: unknown) => KeyStatusSchema.parse(raw);

/** Runs watchKeyStatus and records every view it reports, in order. */
function watch(ask: () => Promise<unknown>) {
  const views: KeyView[] = [];
  const stop = watchKeyStatus(ask, parse, (view) => views.push(view));
  return { views, stop };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe('watchKeyStatus', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports main's answer", async () => {
    const { views } = watch(() => Promise.resolve(OK));
    await settle();
    expect(views).toEqual([{ kind: 'known', status: OK }]);
    await vi.advanceTimersByTimeAsync(KEY_STATUS_TIMEOUT_MS);
    expect(views).toHaveLength(1); // no timeout after an answer
  });

  it('treats a broken answer or an error as no key, so the gate shows', async () => {
    const missing = { kind: 'known', status: { state: 'missing' } };
    const broken = watch(() => Promise.resolve({ ...OK, key: 'x' }));
    const failed = watch(() => Promise.reject(new Error('ipc')));
    await settle();
    expect(broken.views).toEqual([missing]);
    expect(failed.views).toEqual([missing]);
  });

  it('shows the gate if main has not answered in time, instead of a blank window', async () => {
    const { views } = watch(() => new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(KEY_STATUS_TIMEOUT_MS);
    expect(views).toEqual([{ kind: 'timed-out' }]);
    expect(mainArea({ kind: 'timed-out' }, false)).toBe('gate');
    expect(mainArea({ kind: 'timed-out' }, true)).toBe('screen');
  });

  it('still takes a late answer: a valid key after the timeout lifts the gate', async () => {
    let answer: (raw: unknown) => void = () => undefined;
    const { views } = watch(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(KEY_STATUS_TIMEOUT_MS);
    answer(OK);
    await settle();
    expect(views).toEqual([{ kind: 'timed-out' }, { kind: 'known', status: OK }]);
    let view: KeyView = { kind: 'loading' };
    for (const next of views) view = takeStatusAnswer(view, next);
    expect(mainArea(view, false)).toBe('screen');
  });

  it('reports nothing once stopped (the window went away)', async () => {
    let answer: (raw: unknown) => void = () => undefined;
    const { views, stop } = watch(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    stop();
    await vi.advanceTimersByTimeAsync(KEY_STATUS_TIMEOUT_MS);
    answer(OK);
    await settle();
    expect(views).toEqual([]);
  });
});

describe('takeStatusAnswer', () => {
  const late: KeyView = { kind: 'known', status: { state: 'missing' } };

  it.each<KeyView>([{ kind: 'loading' }, { kind: 'timed-out' }])(
    'an answer replaces %o',
    (prev) => {
      expect(takeStatusAnswer(prev, late)).toEqual(late);
    },
  );

  it('a late answer never overwrites a status Settings already reported', () => {
    const fromSettings: KeyView = { kind: 'known', status: OK };
    expect(takeStatusAnswer(fromSettings, late)).toBe(fromSettings);
  });
});

// key-04: a 401 mid-session pushes the new status, so the gate shows without a reload.
describe('watchKeyPushes', () => {
  it('reports each status main pushes, drops malformed ones, and unsubscribes when stopped', () => {
    let listener: ((raw: unknown) => void) | undefined;
    let unsubscribed = false;
    const views: KeyView[] = [];
    const stop = watchKeyPushes(
      (l) => {
        listener = l;
        return () => {
          unsubscribed = true;
        };
      },
      (raw) => KeyStatusSchema.parse(raw),
      (view) => views.push(view),
    );
    listener?.({ state: 'invalid', last4: 'WXYZ' });
    listener?.({ state: 'ok', last4: 'WXYZ', key: 'sk-ant-fake-stray' });
    listener?.('junk');
    expect(views).toEqual([{ kind: 'known', status: { state: 'invalid', last4: 'WXYZ' } }]);
    expect(mainArea(views[0] ?? { kind: 'loading' }, false)).toBe('gate');
    expect(mainArea(views[0] ?? { kind: 'loading' }, true)).toBe('screen');

    stop();
    listener?.({ state: 'missing' });
    expect(views).toHaveLength(1);
    expect(unsubscribed).toBe(true);
  });

  it('a pushed status replaces even one Settings reported: main has the newer word', () => {
    const fromSettings: KeyView = { kind: 'known', status: OK };
    const pushed: KeyView = { kind: 'known', status: { state: 'invalid', last4: 'WXYZ' } };
    expect(takePushedStatus(fromSettings, pushed)).toBe(pushed);
    expect(takePushedStatus({ kind: 'loading' }, pushed)).toBe(pushed);
  });
});
