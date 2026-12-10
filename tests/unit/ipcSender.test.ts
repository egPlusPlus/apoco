import { describe, expect, it } from 'vitest';
import { APP_ORIGIN, isAppSender } from '../../src/main/ipcSender.js';

describe('isAppSender', () => {
  it.each(['app://apoco/', 'app://apoco/index.html', 'app://apoco/settings?x=1#y'])(
    'accepts the app window at %s',
    (url) => {
      expect(isAppSender(url)).toBe(true);
    },
  );

  it.each([
    'app://apocox/',
    'app://apoco.evil.com/',
    'app://apoco:8080/',
    'app://user@apoco/',
    'apps://apoco/',
    'https://apoco/',
    'file:///app://apoco/',
    'not a url',
    '',
    undefined,
  ])('refuses %s', (url) => {
    expect(isAppSender(url)).toBe(false);
  });

  it('names the origin the window is served from', () => {
    expect(APP_ORIGIN).toBe('app://apoco');
  });
});
