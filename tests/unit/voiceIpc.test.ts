import { describe, expect, it } from 'vitest';
import type { IpcSenderEvent } from '../../src/main/ipcGuard.js';
import { contract, type VoiceKind, type VoicePickResult } from '../../src/shared/ipc.js';
import { voiceChannels } from '../../src/shared/voiceIpc.js';
import { registerVoiceIpc, type VoiceModelStore } from '../../src/main/voice/voiceIpc.js';

type Listener = (event: IpcSenderEvent, ...args: unknown[]) => Promise<unknown>;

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
      on: () => {
        throw new Error('voice has no sync channels');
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
    const event: IpcSenderEvent = { senderFrame: url === undefined ? null : { url } };
    return Promise.resolve().then(() => listener(event, ...args));
  };
  return { handlers, picks, adds, call };
}

const APP = 'app://apoco/';

describe('voice IPC', () => {
  it('registers exactly voice:status and voice:model:pick', () => {
    const { handlers } = setup();
    expect([...handlers.keys()].sort()).toEqual([voiceChannels.pick, voiceChannels.status].sort());
    expect(voiceChannels.pick).toBe('voice:model:pick');
    expect(voiceChannels.status).toBe('voice:status');
  });

  it.each([
    ['another origin', 'https://evil.example/'],
    ['a lookalike host', 'app://apoco.evil/'],
    ['a host that only starts like the app', 'app://apocox/'],
    ['a file', 'file:///x'],
    ['no frame', undefined],
  ])('refuses a sender from %s, before any dialog opens', async (_label, url) => {
    const { call, picks, adds } = setup();
    await expect(call(voiceChannels.pick, url, { kind: 'whisper' })).rejects.toThrow(
      'unknown sender',
    );
    await expect(call(voiceChannels.status, url)).rejects.toThrow('unknown sender');
    expect(picks).toEqual([]);
    expect(adds).toEqual([]);
  });

  it.each([
    ['no payload', undefined],
    ['an unknown kind', { kind: 'espeak' }],
    ['a path from the window', { kind: 'whisper', path: '/etc/passwd' }],
    ['a bare string', 'whisper'],
    ['a second argument', { kind: 'whisper' }, '/etc/passwd'],
  ])('answers malformed to %s, without opening a dialog', async (_label, ...payload) => {
    const { call, picks, adds } = setup();
    expect(await call(voiceChannels.pick, APP, ...payload)).toEqual({
      ok: false,
      error: 'malformed',
    });
    expect(picks).toEqual([]);
    expect(adds).toEqual([]);
  });

  it('answers canceled when the dialog is closed without a choice', async () => {
    const { call, adds } = setup({ picked: undefined });
    expect(await call(voiceChannels.pick, APP, { kind: 'piper' })).toEqual({
      ok: false,
      error: 'canceled',
    });
    expect(adds).toEqual([]);
  });

  it('checks the file main picked, for the kind asked for', async () => {
    const { call, picks, adds } = setup({ picked: '/models/en.onnx' });
    expect(await call(voiceChannels.pick, APP, { kind: 'piper' })).toEqual({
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
    await expect(call(voiceChannels.pick, APP, { kind: 'whisper' })).rejects.toThrow();
  });

  it('answers status to the app window, and refuses status with a payload', async () => {
    const { call } = setup();
    expect(await call(voiceChannels.status, APP)).toEqual({ whisper: null, piper: null });
    await expect(call(voiceChannels.status, APP, { kind: 'whisper' })).rejects.toThrow();
  });

  it('is in the IPC contract, so the runtime surface check accepts it', () => {
    expect(contract.invoke).toEqual(
      expect.arrayContaining([voiceChannels.status, voiceChannels.pick]),
    );
  });
});
