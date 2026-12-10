import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it } from 'vitest';
import { channels, type VoiceKind, type VoicePickResult } from '../../src/shared/ipc.js';
import { registerVoiceIpc, type VoiceModelStore } from '../../src/main/voice/voiceIpc.js';

type Listener = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

function setup(opts: { picked?: string | undefined; addResult?: VoicePickResult } = {}) {
  const handlers = new Map<string, Listener>();
  const picks: VoiceKind[] = [];
  const adds: [VoiceKind, string][] = [];
  const models: VoiceModelStore = {
    status: () => ({ whisper: null, piper: null }),
    add: (kind, path) => {
      adds.push([kind, path]);
      return Promise.resolve(
        opts.addResult ?? { ok: true, status: { whisper: null, piper: null } },
      );
    },
  };
  registerVoiceIpc(
    {
      handle: (channel, listener) => {
        expect(handlers.has(channel)).toBe(false);
        handlers.set(channel, listener);
      },
    },
    {
      models,
      pickFile: (kind) => {
        picks.push(kind);
        return Promise.resolve('picked' in opts ? opts.picked : '/models/ggml-a.bin');
      },
    },
  );
  const call = (channel: string, url: string | undefined, ...args: unknown[]) => {
    const listener = handlers.get(channel);
    if (listener === undefined) throw new Error(`no handler for ${channel}`);
    const event = {
      senderFrame: url === undefined ? null : { url },
    } as unknown as IpcMainInvokeEvent;
    return Promise.resolve().then(() => listener(event, ...args));
  };
  return { handlers, picks, adds, call };
}

const APP = 'app://apoco/';

describe('voice IPC', () => {
  it('registers exactly voice:status and voice:model:pick', () => {
    const { handlers } = setup();
    expect([...handlers.keys()].sort()).toEqual([channels.voicePick, channels.voiceStatus].sort());
    expect(channels.voicePick).toBe('voice:model:pick');
    expect(channels.voiceStatus).toBe('voice:status');
  });

  it.each([
    ['another origin', 'https://evil.example/'],
    ['a lookalike host', 'app://apoco.evil/'],
    ['no frame', undefined],
  ])('refuses a sender from %s, before any dialog opens', async (_label, url) => {
    const { call, picks, adds } = setup();
    await expect(call(channels.voicePick, url, { kind: 'whisper' })).rejects.toThrow(
      'unknown sender',
    );
    await expect(call(channels.voiceStatus, url)).rejects.toThrow('unknown sender');
    expect(picks).toEqual([]);
    expect(adds).toEqual([]);
  });

  it.each([
    ['no payload', undefined],
    ['an unknown kind', { kind: 'espeak' }],
    ['a path from the window', { kind: 'whisper', path: '/etc/passwd' }],
    ['a bare string', 'whisper'],
  ])('answers malformed to %s, without opening a dialog', async (_label, payload) => {
    const { call, picks, adds } = setup();
    expect(await call(channels.voicePick, APP, payload)).toEqual({ ok: false, error: 'malformed' });
    expect(picks).toEqual([]);
    expect(adds).toEqual([]);
  });

  it('answers canceled when the dialog is closed without a choice', async () => {
    const { call, adds } = setup({ picked: undefined });
    expect(await call(channels.voicePick, APP, { kind: 'piper' })).toEqual({
      ok: false,
      error: 'canceled',
    });
    expect(adds).toEqual([]);
  });

  it('checks the file main picked, for the kind asked for', async () => {
    const { call, picks, adds } = setup({ picked: '/models/en.onnx' });
    expect(await call(channels.voicePick, APP, { kind: 'piper' })).toEqual({
      ok: true,
      status: { whisper: null, piper: null },
    });
    expect(picks).toEqual(['piper']);
    expect(adds).toEqual([['piper', '/models/en.onnx']]);
  });

  it('refuses to send a result that would leak a path', async () => {
    const leaky = {
      ok: true,
      status: { whisper: { name: 'a.bin', state: 'ok', path: '/Users/me/a.bin' }, piper: null },
    } as unknown as VoicePickResult;
    const { call } = setup({ addResult: leaky });
    await expect(call(channels.voicePick, APP, { kind: 'whisper' })).rejects.toThrow();
  });

  it('answers status to the app window', async () => {
    const { call } = setup();
    expect(await call(channels.voiceStatus, APP)).toEqual({ whisper: null, piper: null });
  });
});
