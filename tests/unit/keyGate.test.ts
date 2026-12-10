import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  KeyRemoveResultSchema,
  KeyStatusSchema,
  KeyTestResultSchema,
  NoPayloadSchema,
} from '../../src/shared/ipc.js';
import {
  askKeyStatus,
  KEY_STATUS_TIMEOUT_MS,
  mainArea,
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

describe('askKeyStatus', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes main's answer through", async () => {
    await expect(askKeyStatus(() => Promise.resolve(OK), parse)).resolves.toEqual({
      kind: 'known',
      status: OK,
    });
  });

  it('treats a broken answer or an error as no key, so the gate shows', async () => {
    const missing = { kind: 'known', status: { state: 'missing' } };
    await expect(askKeyStatus(() => Promise.resolve({ ...OK, key: 'x' }), parse)).resolves.toEqual(
      missing,
    );
    await expect(askKeyStatus(() => Promise.reject(new Error('ipc')), parse)).resolves.toEqual(
      missing,
    );
  });

  it('falls back to the gate if main never answers, instead of a blank window', async () => {
    vi.useFakeTimers();
    const view = askKeyStatus(() => new Promise(() => undefined), parse);
    await vi.advanceTimersByTimeAsync(KEY_STATUS_TIMEOUT_MS);
    const settled = await view;
    expect(settled).toEqual({ kind: 'known', status: { state: 'missing' } });
    expect(mainArea(settled, false)).toBe('gate');
  });
});
