import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openDb } from '../../src/main/db/db.js';
import type { IpcSenderEvent } from '../../src/main/ipcGuard.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { registerListenIpc } from '../../src/main/voice/listenIpc.js';
import { readVoicePrefs, saveVoicePrefs } from '../../src/main/voice/voicePrefs.js';
import { contract } from '../../src/shared/ipc.js';
import { voicePrefsChannels } from '../../src/shared/listenIpc.js';

type Handler = (event: IpcSenderEvent, ...args: unknown[]) => Promise<unknown>;

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'apoco-prefs-'));
  const db = openDb(join(dir, 'tutor.db'));
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const handlers = new Map<string, Handler>();
  const never = () => {
    throw new Error('no listen here');
  };
  registerListenIpc(
    {
      handle: (channel, h) => {
        handlers.set(channel, h);
      },
      on: () => undefined,
    },
    { listener: { start: never, push: never, stop: never }, db, tracer: telemetry.tracer },
  );
  const call = (channel: string, url: string, ...args: unknown[]) => {
    const h = handlers.get(channel);
    if (h === undefined) throw new Error(`no handler for ${channel}`);
    return Promise.resolve().then(() => h({ senderFrame: { url }, sender: { id: 1 } }, ...args));
  };
  const stored = () =>
    db.prepare("SELECT value FROM settings WHERE key = 'voice_review_first'").get();
  const spans = () =>
    db.prepare("SELECT name, attributes FROM spans WHERE name LIKE 'voice.prefs%'").all() as {
      name: string;
      attributes: string;
    }[];
  return { db, call, stored, spans };
}

const APP = 'app://apoco/';

describe('voice prefs', () => {
  it('review-first is off until turned on, and is kept in settings', () => {
    const { db, stored } = setup();
    expect(readVoicePrefs(db)).toEqual({ reviewFirst: false });
    saveVoicePrefs(db, { reviewFirst: true });
    expect(readVoicePrefs(db)).toEqual({ reviewFirst: true });
    expect(stored()).toEqual({ value: 'true' });
    saveVoicePrefs(db, { reviewFirst: false });
    expect(stored()).toEqual({ value: 'false' });
  });

  it('a stored value that is not a boolean reads as off', () => {
    const { db } = setup();
    db.prepare("INSERT INTO settings (key, value) VALUES ('voice_review_first', '\"yes\"')").run();
    expect(readVoicePrefs(db)).toEqual({ reviewFirst: false });
  });

  it('voice:prefs and voice:prefs:set read and write it for the window, in the contract', async () => {
    const { call, spans } = setup();
    const invoke: readonly string[] = contract.invoke;
    expect(invoke).toContain('voice:prefs');
    expect(invoke).toContain('voice:prefs:set');
    expect(await call(voicePrefsChannels.get, APP)).toEqual({ reviewFirst: false });
    expect(await call(voicePrefsChannels.set, APP, { reviewFirst: true })).toEqual({
      reviewFirst: true,
    });
    expect(await call(voicePrefsChannels.get, APP)).toEqual({ reviewFirst: true });
    expect(
      spans().map((s) => ({ name: s.name, attributes: JSON.parse(s.attributes) as unknown })),
    ).toContainEqual({
      name: 'voice.prefs.set',
      attributes: { 'ipc.channel': 'voice:prefs:set', 'voice.review_first': true },
    });
  });

  it.each([
    ['a string', { reviewFirst: 'yes' }],
    ['an extra field', { reviewFirst: true, key: 'x' }],
    ['nothing', undefined],
  ])('refuses %s, and changes nothing', async (_label, payload) => {
    const { call, db } = setup();
    await expect(call(voicePrefsChannels.set, APP, payload)).rejects.toThrow('malformed');
    expect(readVoicePrefs(db)).toEqual({ reviewFirst: false });
  });

  it('refuses another origin', async () => {
    const { call, db } = setup();
    await expect(
      call(voicePrefsChannels.set, 'https://evil.example/', { reviewFirst: true }),
    ).rejects.toThrow('unknown sender');
    expect(readVoicePrefs(db)).toEqual({ reviewFirst: false });
  });
});
