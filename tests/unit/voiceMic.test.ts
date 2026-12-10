import { describe, expect, it } from 'vitest';
import type { VoiceModel, VoiceStatus } from '../../src/shared/ipc.js';
import { MIC_OFF, micAvailability, settleMic, tapMic } from '../../src/shared/voiceMic.js';

// Written from the voice-01 entry: the mic turns on only when both models pass; otherwise
// tapping it says voice isn't set up and links to Settings. No recording yet (voice-02).

const m = (state: VoiceModel['state']): VoiceModel => ({ name: 'f', state });
const status = (whisper: VoiceModel | null, piper: VoiceModel | null): VoiceStatus => ({
  whisper,
  piper,
});

describe('micAvailability', () => {
  it('is ready only when both models are ok', () => {
    expect(micAvailability(status(m('ok'), m('ok')))).toBe('ready');
  });

  it.each([
    ['nothing added', status(null, null)],
    ['only whisper', status(m('ok'), null)],
    ['only piper', status(null, m('ok'))],
    ['whisper missing', status(m('missing'), m('ok'))],
    ['piper changed', status(m('ok'), m('changed'))],
    ['one checking, the other not added', status(m('checking'), null)],
    ['one checking, the other changed', status(m('checking'), m('changed'))],
  ])('is not-set-up with %s', (_label, s) => {
    expect(micAvailability(s)).toBe('not-set-up');
  });

  it.each([
    ['both checking', status(m('checking'), m('checking'))],
    ['one checking, the other ok', status(m('ok'), m('checking'))],
    ['not loaded yet', undefined],
  ])('is checking with %s', (_label, s) => {
    expect(micAvailability(s)).toBe('checking');
  });
});

describe('tapMic', () => {
  it('toggles voice mode when ready, clearing any notice', () => {
    const on = tapMic({ on: false, notice: 'not-set-up' }, 'ready');
    expect(on).toEqual({ on: true, notice: null });
    expect(tapMic(on, 'ready')).toEqual(MIC_OFF);
  });

  it('says voice is not set up, and stays off, when it is not', () => {
    expect(tapMic(MIC_OFF, 'not-set-up')).toEqual({ on: false, notice: 'not-set-up' });
  });

  it('says it is still checking, and stays off, while the launch check runs', () => {
    expect(tapMic(MIC_OFF, 'checking')).toEqual({ on: false, notice: 'checking' });
  });
});

describe('settleMic', () => {
  it('turns voice mode off when a model stops passing', () => {
    expect(settleMic({ on: true, notice: null }, 'not-set-up')).toEqual(MIC_OFF);
  });

  it('drops the notice once both models pass', () => {
    expect(settleMic({ on: false, notice: 'not-set-up' }, 'ready')).toEqual(MIC_OFF);
    expect(settleMic({ on: false, notice: 'checking' }, 'ready')).toEqual(MIC_OFF);
  });

  it('turns a checking notice into not-set-up when the check fails', () => {
    expect(settleMic({ on: false, notice: 'checking' }, 'not-set-up')).toEqual({
      on: false,
      notice: 'not-set-up',
    });
  });

  it('leaves a ready, on mic alone', () => {
    expect(settleMic({ on: true, notice: null }, 'ready')).toEqual({ on: true, notice: null });
  });
});
