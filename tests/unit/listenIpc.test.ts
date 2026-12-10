import { describe, expect, it } from 'vitest';
import type { IpcSenderEvent } from '../../src/main/ipcGuard.js';
import { registerListenIpc, type ListenIpcDeps } from '../../src/main/voice/listenIpc.js';
import {
  MAX_PCM_CHUNK_BYTES,
  listenChannels,
  type ListenResult,
} from '../../src/shared/listenIpc.js';
import { contract } from '../../src/shared/ipc.js';

type Listener = (event: IpcSenderEvent, ...args: unknown[]) => Promise<unknown>;

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const APP = 'app://apoco/';

function setup(answer: ListenResult = { ok: true, transcript: null }) {
  const handlers = new Map<string, Listener>();
  const calls: unknown[][] = [];
  const listener: ListenIpcDeps['listener'] = {
    start: () => {
      calls.push(['start']);
      return Promise.resolve({ ok: true, listenId: ID });
    },
    push: (id, pcm) => {
      calls.push(['push', id, pcm.byteLength]);
      return Promise.resolve(answer);
    },
    stop: (id) => {
      calls.push(['stop', id]);
      return Promise.resolve(answer);
    },
  };
  registerListenIpc(
    {
      handle: (channel, l) => {
        handlers.set(channel, l);
      },
      on: () => {
        throw new Error('listening has no sync channels');
      },
    },
    { listener },
  );
  const call = (channel: string, url: string | undefined, ...args: unknown[]) => {
    const l = handlers.get(channel);
    if (l === undefined) throw new Error(`no handler for ${channel}`);
    return Promise.resolve().then(() =>
      l({ senderFrame: url === undefined ? null : { url } }, ...args),
    );
  };
  return { handlers, calls, call };
}

describe('listen IPC', () => {
  it('registers exactly the three listen channels, all in the contract', () => {
    const { handlers } = setup();
    expect([...handlers.keys()].sort()).toEqual(
      ['voice:listen:start', 'voice:listen:stop', 'voice:pcm'].sort(),
    );
    const invoke: readonly string[] = contract.invoke;
    for (const c of Object.values(listenChannels)) expect(invoke).toContain(c);
  });

  it('starts a listen and passes whole chunks and stops through', async () => {
    const { call, calls } = setup({ ok: true, transcript: { ok: true, text: 'Hi.' } });
    expect(await call(listenChannels.start, APP)).toEqual({ ok: true, listenId: ID });
    const pcm = new Uint8Array(3_200);
    expect(await call(listenChannels.pcm, APP, { listenId: ID, pcm })).toEqual({
      ok: true,
      transcript: { ok: true, text: 'Hi.' },
    });
    expect(await call(listenChannels.stop, APP, { listenId: ID })).toEqual({
      ok: true,
      transcript: { ok: true, text: 'Hi.' },
    });
    expect(calls).toEqual([['start'], ['push', ID, 3_200], ['stop', ID]]);
  });

  it.each([
    ['another origin', 'https://evil.example/'],
    ['a lookalike host', 'app://apoco.evil/'],
    ['no frame', undefined],
  ])('refuses a sender from %s, and nothing reaches the listener', async (_label, url) => {
    const { call, calls } = setup();
    await expect(call(listenChannels.start, url)).rejects.toThrow('unknown sender');
    await expect(
      call(listenChannels.pcm, url, { listenId: ID, pcm: new Uint8Array(2) }),
    ).rejects.toThrow('unknown sender');
    await expect(call(listenChannels.stop, url, { listenId: ID })).rejects.toThrow(
      'unknown sender',
    );
    expect(calls).toEqual([]);
  });

  it.each([
    ['an odd number of bytes', { listenId: ID, pcm: new Uint8Array(3) }],
    ['no bytes', { listenId: ID, pcm: new Uint8Array(0) }],
    ['more than a second', { listenId: ID, pcm: new Uint8Array(MAX_PCM_CHUNK_BYTES + 2) }],
    ['numbers, not bytes', { listenId: ID, pcm: [0, 0, 1, 1] }],
    ['a string', { listenId: ID, pcm: 'AAAA' }],
    ['a made-up id', { listenId: '../../etc', pcm: new Uint8Array(2) }],
    ['an extra field', { listenId: ID, pcm: new Uint8Array(2), path: '/tmp/x.wav' }],
    ['no payload', undefined],
  ])('answers malformed to a chunk with %s, before the listener', async (_label, payload) => {
    const { call, calls } = setup();
    expect(await call(listenChannels.pcm, APP, payload)).toEqual({
      ok: false,
      error: 'malformed',
    });
    expect(calls).toEqual([]);
  });

  it('accepts a full one-second chunk', async () => {
    const { call, calls } = setup();
    const pcm = new Uint8Array(MAX_PCM_CHUNK_BYTES);
    expect(await call(listenChannels.pcm, APP, { listenId: ID, pcm })).toEqual({
      ok: true,
      transcript: null,
    });
    expect(calls).toEqual([['push', ID, MAX_PCM_CHUNK_BYTES]]);
  });

  it('refuses a stop with a bad id or a second argument, and a start with any', async () => {
    const { call, calls } = setup();
    expect(await call(listenChannels.stop, APP, { listenId: 'x' })).toEqual({
      ok: false,
      error: 'malformed',
    });
    expect(await call(listenChannels.stop, APP, { listenId: ID }, 'more')).toEqual({
      ok: false,
      error: 'malformed',
    });
    await expect(call(listenChannels.start, APP, { model: '/tmp/x.bin' })).rejects.toThrow(
      'malformed payload',
    );
    expect(calls).toEqual([]);
  });

  it('never sends a reply outside the contract', async () => {
    const { call } = setup({ ok: true, transcript: { ok: true, text: 'x'.repeat(4_001) } });
    await expect(call(listenChannels.stop, APP, { listenId: ID })).rejects.toThrow();
  });
});
