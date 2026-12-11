import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Pins what the window can reach through window.apoco: each method, the channel it uses, how
// (invoke, sendSync or on) and exactly what it sends. The preload is loaded against a fake
// electron that records every ipcRenderer call, so this holds whichever files define the
// channels; only a change to what crosses IPC should make it fail.

interface Recorded {
  readonly method: string;
  readonly args: readonly unknown[];
  readonly reply: object;
}

const fake = vi.hoisted(() => {
  const calls: Recorded[] = [];
  const exposed: { name: string; api: unknown }[] = [];
  let replies = 0;
  // Any ipcRenderer method is recorded, so a send, once or postMessage shows up as itself.
  const ipcRenderer = new Proxy(
    {},
    {
      get: (_target, method) =>
        typeof method === 'string'
          ? (...args: unknown[]) => {
              replies += 1;
              const reply = { reply: replies };
              calls.push({ method, args, reply });
              // invoke answers with a promise, as Electron's does; everything else answers at once.
              return method === 'invoke' ? Promise.resolve(reply) : reply;
            }
          : undefined,
    },
  );
  const contextBridge = {
    exposeInMainWorld: (name: string, api: unknown) => {
      exposed.push({ name, api });
    },
  };
  return { calls, exposed, electron: { ipcRenderer, contextBridge } };
});
vi.mock('electron', () => fake.electron);

type Method = (...args: unknown[]) => unknown;

function isMethod(value: unknown): value is Method {
  return typeof value === 'function';
}

let apoco: ReadonlyMap<string, Method>;
let callsAtLoad: Recorded[];

beforeAll(async () => {
  await import('../../src/main/preload.js');
  callsAtLoad = fake.calls.splice(0);
  const api: unknown = fake.exposed[0]?.api;
  if (typeof api !== 'object' || api === null) throw new Error('preload exposed no object');
  const methods = new Map<string, Method>();
  for (const [name, value] of Object.entries(api)) {
    if (!isMethod(value)) throw new Error(`window.apoco.${name} is not a function`);
    methods.set(name, value);
  }
  apoco = methods;
});

beforeEach(() => {
  fake.calls.splice(0);
});

function method(name: string): Method {
  const m = apoco.get(name);
  if (m === undefined) throw new Error(`window.apoco has no ${name}`);
  return m;
}

/** A request the preload passes through untouched; main parses it. */
const request = (of: string) => ({ request: of, nested: { n: 1 } });

interface Case {
  readonly name: string;
  readonly args: readonly unknown[];
  readonly via: 'invoke' | 'sendSync';
  readonly channel: string;
  readonly sends: readonly unknown[];
}

const pcm = new Uint8Array([1, 2, 3, 4]);
const image = new Uint8Array([9, 8, 7]);

/** Every window.apoco method that asks main, as it is today. */
const ASKS: readonly Case[] = [
  { name: 'health', args: [], via: 'invoke', channel: 'app:health', sends: [] },
  { name: 'keyStatus', args: [], via: 'invoke', channel: 'key:status', sends: [] },
  {
    name: 'setKey',
    // Whitespace around it, so a trim or any other change in the preload shows.
    args: ['  pasted text\n'],
    via: 'invoke',
    channel: 'key:set',
    sends: ['  pasted text\n'],
  },
  { name: 'testKey', args: [], via: 'invoke', channel: 'key:test', sends: [] },
  { name: 'removeKey', args: [], via: 'invoke', channel: 'key:remove', sends: [] },
  { name: 'voiceStatus', args: [], via: 'invoke', channel: 'voice:status', sends: [] },
  {
    name: 'pickVoiceModel',
    args: ['piper'],
    via: 'invoke',
    channel: 'voice:model:pick',
    sends: [{ kind: 'piper' }],
  },
  { name: 'usageThisMonth', args: [], via: 'invoke', channel: 'query:usage', sends: [] },
  {
    name: 'createSession',
    args: [request('create')],
    via: 'invoke',
    channel: 'session:create',
    sends: [request('create')],
  },
  {
    name: 'saveDraft',
    args: [request('draft')],
    via: 'invoke',
    channel: 'session:draft',
    sends: [request('draft')],
  },
  {
    name: 'saveDraftNow',
    args: [request('draft now')],
    via: 'sendSync',
    channel: 'session:draft-now',
    sends: [request('draft now')],
  },
  { name: 'getSession', args: ['s1'], via: 'invoke', channel: 'query:session', sends: ['s1'] },
  { name: 'openQuestions', args: [], via: 'invoke', channel: 'query:questions', sends: [] },
  { name: 'notes', args: [], via: 'invoke', channel: 'query:notes', sends: [] },
  { name: 'pickNotesFolder', args: [], via: 'invoke', channel: 'notes:folder:pick', sends: [] },
  {
    name: 'sendMessage',
    args: [request('send')],
    via: 'invoke',
    channel: 'session:send',
    sends: [request('send')],
  },
  {
    name: 'respond',
    args: [request('respond')],
    via: 'invoke',
    channel: 'session:respond',
    sends: [request('respond')],
  },
  {
    name: 'stopTurn',
    args: [request('stop')],
    via: 'invoke',
    channel: 'session:stop',
    sends: [request('stop')],
  },
  { name: 'getThread', args: ['s2'], via: 'invoke', channel: 'query:thread', sends: ['s2'] },
  {
    name: 'addAttachment',
    args: [image],
    via: 'invoke',
    channel: 'attachment:add',
    sends: [image],
  },
  {
    name: 'getAttachment',
    args: ['a1'],
    via: 'invoke',
    channel: 'query:attachment',
    sends: ['a1'],
  },
  { name: 'agents', args: [], via: 'invoke', channel: 'query:agents', sends: [] },
  {
    name: 'savePrompt',
    args: [request('prompt')],
    via: 'invoke',
    channel: 'agent:prompt:save',
    sends: [request('prompt')],
  },
  { name: 'builderMode', args: [], via: 'invoke', channel: 'query:builder-mode', sends: [] },
  {
    name: 'setBuilderMode',
    args: ['guided'],
    via: 'invoke',
    channel: 'settings:builder-mode',
    sends: ['guided'],
  },
  { name: 'startListening', args: [], via: 'invoke', channel: 'voice:listen:start', sends: [] },
  { name: 'sendPcm', args: [pcm], via: 'invoke', channel: 'voice:pcm', sends: [pcm] },
  {
    name: 'stopListening',
    args: ['l1'],
    via: 'invoke',
    channel: 'voice:listen:stop',
    sends: [{ listenId: 'l1' }],
  },
  { name: 'voicePrefs', args: [], via: 'invoke', channel: 'voice:prefs', sends: [] },
  {
    name: 'setVoicePrefs',
    args: [request('prefs')],
    via: 'invoke',
    channel: 'voice:prefs:set',
    sends: [request('prefs')],
  },
];

/** The window.apoco methods that subscribe to main's events, and the channels each listens on. */
const SUBSCRIPTIONS = {
  onKeyStatus: ['key:changed'],
  onTurnEvent: ['turn:delta', 'turn:done', 'turn:error'],
} as const;

// The whole surface, stated on its own so the counts read at a glance.
const INVOKE_CHANNELS = [
  'agent:prompt:save',
  'app:health',
  'attachment:add',
  'key:remove',
  'key:set',
  'key:status',
  'key:test',
  'notes:folder:pick',
  'query:agents',
  'query:attachment',
  'query:builder-mode',
  'query:notes',
  'query:questions',
  'query:session',
  'query:thread',
  'query:usage',
  'session:create',
  'session:draft',
  'session:respond',
  'session:send',
  'session:stop',
  'settings:builder-mode',
  'voice:listen:start',
  'voice:listen:stop',
  'voice:model:pick',
  'voice:pcm',
  'voice:prefs',
  'voice:prefs:set',
  'voice:status',
];
const SYNC_CHANNELS = ['session:draft-now'];
const EVENT_CHANNELS = ['key:changed', 'turn:delta', 'turn:done', 'turn:error'];

/** Unsubscribing: removeListener and its alias off do the same, so either is accepted. */
function removals(calls: readonly Recorded[]): { m: string; args: readonly unknown[] }[] {
  return calls
    .map(({ method: m, args }) => ({ m: m === 'off' ? 'removeListener' : m, args }))
    .sort((a, b) => String(a.args[0]).localeCompare(String(b.args[0])));
}

/** The `on` registrations a subscribe call made: channel and the handler it registered. */
function registrations(calls: readonly Recorded[]): { channel: unknown; handler: Method }[] {
  return calls.map(({ method: m, args }) => {
    const [channel, handler] = args;
    if (m !== 'on' || !isMethod(handler)) throw new Error(`expected ipcRenderer.on, got ${m}`);
    return { channel, handler };
  });
}

describe('preload', () => {
  it('exposes one object, as window.apoco, and calls nothing on ipcRenderer while loading', () => {
    expect(fake.exposed.map((e) => e.name)).toEqual(['apoco']);
    expect(callsAtLoad).toEqual([]);
  });

  it('exposes exactly the methods pinned here', () => {
    const pinned = [...ASKS.map((c) => c.name), ...Object.keys(SUBSCRIPTIONS)];
    expect([...apoco.keys()].sort()).toEqual(pinned.sort());
    expect(apoco.size).toBe(32);
  });

  it.each(ASKS)('$name uses $via on $channel with exactly what it is given to send', async (c) => {
    const result = method(c.name)(...c.args);
    expect(fake.calls.map(({ method: m, args }) => ({ m, args }))).toStrictEqual([
      { m: c.via, args: [c.channel, ...c.sends] },
    ]);
    // main's reply comes back as it is: resolved for invoke, returned for sendSync.
    const reply = fake.calls[0]?.reply;
    if (c.via === 'invoke') await expect(result).resolves.toBe(reply);
    else expect(result).toBe(reply);
  });

  it.each(ASKS)('$name forwards nothing beyond the arguments it declares', (c) => {
    method(c.name)(...c.args, 'smuggled', { extra: true });
    expect(fake.calls.map(({ args }) => args)).toStrictEqual([[c.channel, ...c.sends]]);
  });

  it('onKeyStatus listens on key:changed, hands over only the payload, and unsubscribes', () => {
    const listener = vi.fn();
    const unsubscribe = method('onKeyStatus')(listener);
    const [registered, ...more] = registrations(fake.calls.splice(0));
    expect(more).toEqual([]);
    expect(registered?.channel).toBe('key:changed');

    registered?.handler({ sender: 'event' }, { state: 'missing' });
    expect(listener.mock.calls).toStrictEqual([[{ state: 'missing' }]]);

    if (!isMethod(unsubscribe)) throw new Error('onKeyStatus returned no unsubscribe');
    unsubscribe();
    expect(removals(fake.calls)).toStrictEqual([
      { m: 'removeListener', args: ['key:changed', registered?.handler] },
    ]);
  });

  it('onTurnEvent listens on each turn channel, tags each payload with its type, and unsubscribes all', () => {
    const listener = vi.fn();
    const unsubscribe = method('onTurnEvent')(listener);
    const registered = registrations(fake.calls.splice(0));
    // The order they are registered in is not visible to the window, so it is not pinned.
    expect(registered.map((r) => r.channel).sort()).toEqual([
      'turn:delta',
      'turn:done',
      'turn:error',
    ]);

    const tags = [
      ['turn:delta', 'delta'],
      ['turn:done', 'done'],
      ['turn:error', 'error'],
    ] as const;
    for (const [channel, type] of tags) {
      listener.mockClear();
      const payload = { on: channel };
      registered.find((r) => r.channel === channel)?.handler({ sender: 'event' }, payload);
      expect(listener.mock.calls).toStrictEqual([[{ type, payload }]]);
    }

    if (!isMethod(unsubscribe)) throw new Error('onTurnEvent returned no unsubscribe');
    unsubscribe();
    expect(removals(fake.calls)).toStrictEqual(
      registered
        .map(({ channel, handler }) => ({ m: 'removeListener', args: [channel, handler] }))
        .sort((a, b) => String(a.args[0]).localeCompare(String(b.args[0]))),
    );
  });

  it('uses 29 invoke, 1 sendSync and 4 event channels in all, and nothing else', () => {
    for (const c of ASKS) method(c.name)(...c.args);
    for (const name of Object.keys(SUBSCRIPTIONS)) method(name)(vi.fn());
    const used = (m: string) =>
      [...new Set(fake.calls.filter((c) => c.method === m).map((c) => c.args[0]))].sort();
    expect(used('invoke')).toEqual(INVOKE_CHANNELS);
    expect(used('sendSync')).toEqual(SYNC_CHANNELS);
    expect(used('on')).toEqual(EVENT_CHANNELS);
    expect([...new Set(fake.calls.map((c) => c.method))].sort()).toEqual([
      'invoke',
      'on',
      'sendSync',
    ]);
    expect([INVOKE_CHANNELS.length, SYNC_CHANNELS.length, EVENT_CHANNELS.length]).toEqual([
      29, 1, 4,
    ]);
    expect(Object.values(SUBSCRIPTIONS).flat().sort()).toEqual(EVENT_CHANNELS);
  });
});
